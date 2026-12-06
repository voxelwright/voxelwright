// The march's per-pixel cuts (#704) change what a frame costs and not what it shows. In the San Francisco realm, at
// two views of Course 1 (the chase camera's, from scripts/frame-ledger-rail.json), each cut is switched off through
// `march.reshade` and the same view is drawn again:
//
//   near probes  (march-shade.ts NEAR_PROBES, `solidNear` and `kindNear`): every cell within five of the cell a pixel
//                meets answers the same both ways (an audit drawn by the shader itself), and the picture with and
//                without is the same but for a pixel or two in a hundred thousand, in a view where the normals and
//                trims they serve shade over 1% of it.
//   sun spans    (sun-spans.ts, SUN_SPANS): the same to the byte, in a view where the sun's shadows fall, with the
//                spans live.
//   mark crossings (marks.ts MARK_CROSSINGS_LAZY): the same to the byte, in a view with road marks.
//   lazy sky     (LAZY_MIRROR_SKY): with mirrors in the picture, no further from the picture than two shots of it are
//                from each other (traced reflections carry a noise that moves).
//   octant skip  (march-trace.ts OCTANT_SKIP): the rays take fewer steps with it (counted, `engine.stepsBy`: no clock),
//                and the picture differs in no more than a few pixels in a thousand (a step's rounding at an edge).
//
// And each cut's work is counted with it on and off, a pixel (the SHADE_CUT tallies, shown by a step-count picture):
// walks down the tree from its top, texels of the sun's maps read, road-mark segments walked.
//
// No timing: a shared GPU makes a millisecond bound flake. scripts/frame-ledger.mjs --only march measures the time.
//
//   node sf/build.mjs --fast --reuse dist-sf --out /tmp/sf-cuts && node test/march-cuts.mjs --dist /tmp/sf-cuts
//   node test/march-cuts.mjs [--dist dist-sf] [--headed] [--soft]
//
// --soft only compiles: the page is opened on Chrome's software WebGPU adapter (SwiftShader, on the CPU), which takes
// no GPU turn, and the shaders are compiled once with every switch and every SHADE_CUT group swapped in
// (`march.checkShaders`: the texts only, no pipeline, which on that adapter is minutes each). A shader that is not
// WGSL says so in two or three minutes, where the queue for the GPU can be twenty. The place is never whole there in
// any time worth waiting, so nothing is compared.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const rail = JSON.parse(readFileSync(join(here, '..', 'scripts', 'frame-ledger-rail.json'), 'utf8'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
/** The fewest steps the octant skip must save a plain ray, and the most of the picture it may change. */
const FEWER = 0.04, MAY_DIFFER = 0.004
/** The rail's eye `s` metres along (scripts/frame-ledger.mjs `railAt`). */
const railAt = (s) => {
  const P = rail.points, n = rail.atMs.length, f = Math.max(0, Math.min(n - 1.001, s / rail.stepM)), i = Math.floor(f), u = f - i
  const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 3)
  const dx = P[3 * b] - P[3 * a], dy = P[3 * b + 1] - P[3 * a + 1], dz = P[3 * b + 2] - P[3 * a + 2]
  return { x: P[3 * i] + (P[3 * i + 3] - P[3 * i]) * u, y: P[3 * i + 1] + (P[3 * i + 4] - P[3 * i + 1]) * u, z: P[3 * i + 2] + (P[3 * i + 5] - P[3 * i + 2]) * u, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz) || 1) - 0.08 }
}

const site = await plain(dist, '127.0.0.1', 0)
const soft = has('soft')
// (Two minutes is as long as a lane waits for the GPU: without a turn by then, do something else and come back.)
const back = soft ? () => {} : await Promise.race([turn(), new Promise((done) => setTimeout(() => done(null), 120_000))])
if (!back) { console.error('march-cuts: no GPU turn within two minutes: nothing checked'); site.stop(); process.exit(75) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await chromium.launch({ ...CHROME, ...(soft ? { args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'] } : {}), headless: !has('headed') })
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })).newPage()
  page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
  page.on('console', (m) => { if (/Error while parsing WGSL|GPUPipelineError|is invalid due to/.test(m.text())) console.log(`  page ${m.type()}: ${m.text().slice(0, 1200)}`) })
  await page.goto(`${site.url}/sf/index.html?hour=22&rain=0&fog=0.1&rest=0&headless=1`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  if (soft) {
    await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || globalThis.engine?.march, null, { timeout: 300_000 })
    const variants = [{}, { NEAR_PROBES: 'false' }, { SUN_SPANS: 'false' }, { OCTANT_SKIP: 'false' }, { LAZY_MIRROR_SKY: 'false' }, { MARK_CROSSINGS_LAZY: 'false' }, ...[1, 2, 4, 8, 16, 32, 64, 128, 254, 256, 512, 1024].map((bits) => ({ SHADE_CUT: `${bits}u` }))]
    const got = await page.evaluate(async (variants) => {
      const e = globalThis.engine
      if (!e?.march) return [`the page did not open: ${document.body?.innerText?.slice(0, 300)}`]
      const wrong = []
      for (const consts of variants) {
        const met = new Set()
        const swap = (w) => { for (const [name, value] of Object.entries(consts)) w = w.replace(new RegExp(`const ${name}: (\\w+) = [^;]+;`), (_, type) => { met.add(name); return `const ${name}: ${type} = ${value};` }); return w }
        try { await e.march.checkShaders(swap, swap) } catch (error) { wrong.push(`${JSON.stringify(consts)}: ${String(error?.message ?? error).slice(0, 600)}`); continue }
        for (const name of Object.keys(consts)) if (!met.has(name)) wrong.push(`no \`const ${name}\` line in the march's shaders`)
      }
      return wrong
    }, variants)
    check(got.length === 0, `on the software adapter the march compiles as shipped and with each of ${variants.length - 1} switches and groups swapped in${got.length ? `:\n       ${got.join('\n       ')}` : ''}`)
    throw new Error('soft: compiled only')
  }
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 300_000 })
  if (await page.evaluate(() => globalThis.engine.explore.state !== 'in')) await page.evaluate(() => globalThis.engine.explore.go())
  await page.waitForFunction(() => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet, null, { timeout: 180_000 })
  await page.evaluate(() => { const e = globalThis.engine; e.scale = 0.5; if (e.me?.on) e.me.walk(false) })
  for (const [name, metres] of [['embarcadero', 240], ['broadway', 4440]]) {
    await page.evaluate((pose) => { Object.assign(globalThis.engine.pose, pose) }, railAt(metres))
    await page.waitForTimeout(500)
    await page.waitForFunction(() => { const e = globalThis.engine, s = e.world.stats; return s.wanted === 0 && s.stale === 0 && (e.march.sun.undrawn ?? 0) === 0 }, null, { timeout: 120_000 }).catch(() => null)
    await page.waitForTimeout(1500)
    const got = await page.evaluate(async (pose) => {
      const e = globalThis.engine
      Object.assign(e.pose, pose)
      /** The march's shaders with these switches' const lines set so (none: as shipped). */
      const shaders = async (consts) => {
        const met = new Set()
        const swap = (w) => { for (const [name, value] of Object.entries(consts)) w = w.replace(new RegExp(`const ${name}: (\\w+) = [^;]+;`), (_, type) => { met.add(name); return `const ${name}: ${type} = ${value};` }); return w }
        await e.march.reshade(swap, swap)
        for (const name of Object.keys(consts)) if (!met.has(name)) throw new Error(`no \`const ${name}\` line in the march's shaders`)
      }
      await shaders({})
      // (The sun's tiles are held as they are: one drawn again between two shots moves a shadow's edge.)
      e.off.add('sun')
      await new Promise((done) => setTimeout(done, 500))
      // The view is the baseline once it holds still: two shots three seconds apart the same (a sector or a far
      // tile still arriving changes one), at most ten tries.
      let kept = await e.marchShot(), held = false
      for (let tries = 0; tries < 10 && !held; tries++) {
        await new Promise((done) => setTimeout(done, 3000))
        const next = await e.marchShot(kept.bytes)
        held = next.most === 0
        kept = next
      }
      const again = await e.marchShot(kept.bytes), steps = await e.stepsBy(false)
      const glass = await e.marchShot(undefined, true), glassAgain = await e.marchShot(glass.bytes, true)
      const spansLive = e.march.sun.spansLive
      await shaders({ NEAR_PROBES: 'false' })
      const farProbes = await e.marchShot(kept.bytes)
      await shaders({ SUN_SPANS: 'false' })
      const noSpans = await e.marchShot(kept.bytes)
      await shaders({ LAZY_MIRROR_SKY: 'false' })
      const eagerSky = await e.marchShot(glass.bytes, true)
      await shaders({ MARK_CROSSINGS_LAZY: 'false' })
      const eagerMarks = await e.marchShot(kept.bytes)
      await shaders({ OCTANT_SKIP: 'false' })
      const noSkip = await e.marchShot(kept.bytes), stepsNoSkip = await e.stepsBy(false)
      // (What each cut serves in this view: a view with none of it would hold the cut to nothing.)
      await shaders({ SHADE_CUT: '6u' })
      const noNormals = await e.marchShot(kept.bytes)
      await shaders({ SHADE_CUT: '8u' })
      const noShadows = await e.marchShot(kept.bytes)
      await shaders({ SHADE_CUT: '32u' })
      const noMarks = await e.marchShot(kept.bytes)
      // The near probes' audit: red where a cell round the one met answers differently the two ways, green where none does.
      await shaders({ SHADE_CUT: '1024u' })
      const audit = (await e.marchShot()).bytes
      let asked = 0, wrong = 0
      for (let i = 0; i < audit.length; i += 4) { if (audit[i + 1] > audit[i] + 40) asked++; else if (audit[i] > audit[i + 1] + 40) wrong++ }
      // Work counted, not timed (a SHADE_CUT tally shows in a step-count picture): each cut on and off.
      const tally = async (bits, consts = {}) => { await shaders({ ...consts, SHADE_CUT: `${bits}u` }); return (await e.stepsBy(false)).mean }
      const work = {
        walks: await tally(4096), walksFar: await tally(4096, { NEAR_PROBES: 'false' }),
        sunReads: await tally(8192), sunReadsMap: await tally(8192, { SUN_SPANS: 'false' }),
        segments: await tally(16384), segmentsTwice: await tally(16384, { MARK_CROSSINGS_LAZY: 'false' }),
      }
      await shaders({})
      // (And the view at the end as at the start, or the comparisons between were of a view that moved.)
      const atEnd = await e.marchShot(kept.bytes)
      e.off.delete('sun')
      const r = (d) => ({ differ: d.differ, most: d.most })
      return { held, atEnd: r(atEnd), again: r(again), glassAgain: r(glassAgain), spansLive, farProbes: r(farProbes), noSpans: r(noSpans), eagerSky: r(eagerSky), noSkip: r(noSkip), eagerMarks: r(eagerMarks), noNormals: r(noNormals), noShadows: r(noShadows), noMarks: r(noMarks), audit: { asked, wrong }, work, steps: steps.mean, stepsNoSkip: stepsNoSkip.mean, faults: (e.gpu.faults ?? []).length }
    }, railAt(metres)).catch((error) => ({ error: String(error?.message ?? error) }))
    if (got.error) { check(false, `${name}: ${got.error}`); continue }
    console.log(`  ${name}: ${JSON.stringify(got)}`)
    check(got.held && got.again.most === 0 && got.atEnd.most === 0, `${name}: the view held still: two shots of it are the same picture, and so is one at the end (most apart ${got.again.most} and ${got.atEnd.most} in 255)`)
    check(got.noNormals.differ > 0.01, `${name}: the fitted normals and trims shade ${(100 * got.noNormals.differ).toFixed(1)}% of this view (over 1%: the near probes have work here)`)
    check(got.audit.wrong === 0 && got.audit.asked > 20_000, `${name}: solidNear and kindNear answer as solidAt and kindAt for all 1,089 cells round the cell met at each of ${got.audit.asked} pixels (${got.audit.wrong} pixels with a different answer)`)
    // (Not to the byte: with every answer the same, the two compiled shaders still round a pixel or two in a hundred thousand differently.)
    check(got.farProbes.differ <= 0.0001 && got.farProbes.most <= 6, `${name}: neighbours asked through solidNear and kindNear and from the top of the tree shade alike (${(100 * got.farProbes.differ).toFixed(4)}% of pixels differ, most apart ${got.farProbes.most}; at most 0.01% and 6 in 255)`)
    check(got.spansLive === true && got.noShadows.differ > 0.01, `${name}: the sun's spans are live, and its shadows fall on ${(100 * got.noShadows.differ).toFixed(1)}% of this view (over 1%)`)
    check(got.noSpans.most === 0, `${name}: a shadow read through the spans and from the map's own texels is the same (${(100 * got.noSpans.differ).toFixed(3)}% of pixels differ, most apart ${got.noSpans.most})`)
    check(got.noMarks.differ > 0.001 && got.eagerMarks.most === 0, `${name}: the road's marks cover ${(100 * got.noMarks.differ).toFixed(2)}% of this view (over 0.1%), and are the same with their crossings looked for only where lines run askew (most apart ${got.eagerMarks.most})`)
    check(got.eagerSky.differ <= got.glassAgain.differ + 0.002, `${name}: with mirrors, the sky worked out only where shown changes ${(100 * got.eagerSky.differ).toFixed(3)}% of the picture, and two shots of it differ by ${(100 * got.glassAgain.differ).toFixed(3)}%`)
    const w = got.work, less = (a, b) => `${a} against ${b} (${Math.round(100 * (1 - a / b))}% fewer)`
    check(w.walks <= w.walksFar * 0.6, `${name}: walks down the tree from its top for the near probes, a pixel: ${less(w.walks, w.walksFar)}; at least 40% fewer`)
    check(w.sunReads <= w.sunReadsMap * 0.75, `${name}: texels of the sun's maps and spans read, a pixel: ${less(w.sunReads, w.sunReadsMap)}; at least 25% fewer`)
    check(w.segments < w.segmentsTwice, `${name}: road-mark segments walked, a pixel: ${less(w.segments, w.segmentsTwice)}`)
    check(got.steps < got.stepsNoSkip && (name !== 'embarcadero' || got.steps <= got.stepsNoSkip * (1 - FEWER)), `${name}: a plain ray takes ${got.steps} steps with the octant skip, ${got.stepsNoSkip} without (fewer${name === 'embarcadero' ? `, by at least ${100 * FEWER}% on this open street` : ''})`)
    check(got.noSkip.differ <= MAY_DIFFER, `${name}: the octant skip changes ${(100 * got.noSkip.differ).toFixed(3)}% of the picture (at most ${100 * MAY_DIFFER}%)`)
    check(got.faults === 0, `${name}: no WebGPU fault (${got.faults})`)
  }
} catch (error) { if (error?.message !== 'soft: compiled only') failures.push(String(error?.stack ?? error)) } finally { await browser.close().catch(() => {}); site.stop(); back() }
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('march-cuts: ok')
process.exit(0)
