// The San Francisco realm's sky (#450), from the static folder: beside test/sf.mjs, which measures
// the rest of the realm. Served as any host of plain files serves it, opened in Chrome with WebGPU.
//
//   node test/sf-look.mjs [--no-build] [--dist dist-sf] [--base dist-sf-base] [--only gate,look,steady] [--rounds 5] [--shots ~/.village/engine/sf/look]
//
// It says:
//   - gate: what the march costs on a clear dry day at the park's camera, at street level on Taylor St and 150 m over
//     the park, this folder (B) against `--base`, a folder built from the commit before the weather (A): both pages up
//     in one browser, measured in turn (A B, B A, ...) at 1280 x 720 by the page's own `paced`, each pair counted only
//     when the fixed work (`quiet`) said the GPU was quiet beside it. At 1280 x 720, as test/sf.mjs measures. Fails where B is dearer than A by more than the
//     pairs lie apart and 3%.
//   - look: clear, overcast, fog rolling in, rain and night at the park, each a picture and a number that says it
//     took (the picture's light and contrast, the march's own state), and a change of weather caught halfway.
//   - steady: the first view at night on a phone, still, filmed for three seconds with TAA on: no patch of it bigger
//     than a few windows goes one way and back again frame after frame. The owner filmed the roofs past the BLOG sign
//     flickering there (December 2026): where a far model's roof lay level with the cells' roof, the cells' rays moved
//     with TAA's jitter and the faces did not, and the two took the roof in turns (far.ts `ours`).
// (Its `controls` part measured the realm's bare keys, `?hud=classic`, removed in #255: the controls in play are
// test/sf-hud.mjs's.)
//
// The base folder: `git worktree add /tmp/base <base>; cd /tmp/base/engine; npm ci; npm run core; node sf/build.ts --out <here>/dist-sf-base`,
// or from this checkout before the change. Without it the gate fails (`--only look` leaves it out).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, film, has, here, launchChrome, quiet, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.ts'
import { plain } from '../player/serve.ts'

const dist = resolve(here, arg('dist', 'dist-sf')), base = resolve(here, arg('base', 'dist-sf-base')), shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'look'))
const only = new Set(arg('only', 'gate,look,steady').split(',')), rounds = Number(arg('rounds', '5'))
const round = (n, to = 2) => Math.round(n * 10 ** to) / 10 ** to
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.ts'), '--out', dist, ...(has('dist') ? ['--fresh-out'] : [])], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
  console.log(built.stdout.trim())
}
if (!existsSync(join(dist, 'sf/index.html'))) {
  console.error(`No SF build at ${dist}. Build it first or omit --no-build.`)
  process.exit(1)
}
mkdirSync(shots, { recursive: true })

// The gate times the GPU against another build: it holds every turn on it (kit.mjs `quiet`), so no other thread's check draws beside it.
const back = only.has('gate') ? await quiet() : await turn()
const browser = await launchChrome()
const sites = []
const serve = async (dir) => { const s = await plain(dir, '127.0.0.1'); sites.push(s); return s }
/** A page of a folder, up with the world round the park whole. */
const open = async (site, context, { look = false } = {}) => {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) errors.push(m.text()) })
  // Keep the minimap and weapon glass in the DOM for look. The hardware UI pass paints them into the world itself.
  await page.goto(`${site.url}/sf/index.html${look ? '?hwui=0' : ''}`)
  await page.waitForFunction(() => document.documentElement.dataset.failed === '1' || globalThis.engine?.seen?.whole > 0, null, { timeout: 180_000 })
  if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw Error(`SF failed to load: ${errors.slice(0, 3).join(' | ')}`)
  if (look) {
    // The world can draw before homecoming is installed. Wait for the final swing into the body, then release the eye.
    await page.waitForFunction(() => {
      const e = globalThis.engine
      return e.homecoming?.landed && e.explore?.state === 'in'
    }, null, { timeout: 90_000 })
    await page.evaluate(() => {
      const e = globalThis.engine
      if (e.me?.on) e.me.walk(false)
    })
  } else await page.evaluate(() => globalThis.engine.first?.engage())
  page.errors = errors
  return page
}
const waitForWorld = (page) => page.waitForFunction(() => { const e = globalThis.engine, s = e.world.stats; return s.wanted === 0 && s.stale === 0 && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0 }, null, { timeout: 90_000, polling: 250 })
const settle = (page) => waitForWorld(page).catch(() => null)
const PARK = { x: 51646.7, y: 85.98, z: 66402.3, yaw: 2.09798, pitch: -0.00916 }
/** The three places test/sf.mjs times: the park's camera (fov 25), Taylor St at a person's eye, 150 m over the park. */
const places = async (page) => {
  const ground = await page.evaluate(({ x, z }) => globalThis.engine.ground(x, z), PARK)
  const street = { x: 51590, z: 66300, yaw: -0.164, pitch: 0 }
  street.y = (await page.evaluate(({ x, z }) => globalThis.engine.ground(x, z), street)) + 1.7
  return [['park', PARK, 25.05], ['street', street, 70], ['up150', { ...PARK, y: ground + 150, pitch: -0.35 }, 70]]
}
const pose = (page, at, fov) => page.evaluate(({ at, fov }) => { const e = globalThis.engine; Object.assign(e.pose, at); e.fov = fov }, { at, fov })

try {
  // ── The gate: a clear dry day costs what it cost ──
  if (only.has('gate')) {
    console.log('\ngate: the march on a clear dry day, this folder (B) against the base (A)')
    if (!existsSync(join(base, 'sf/index.html'))) check(false, `no base folder at ${base}: build one from the commit before the weather`)
    else {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
      const pages = { A: await open(await serve(base), context), B: await open(await serve(dist), context) }
      for (const p of Object.values(pages)) await p.evaluate(() => { const e = globalThis.engine; e.scale = 1; e.resting = true })
      const measure = (page) => page.evaluate(async () => {
        const e = globalThis.engine, quiet = [await e.quiet()], three = []
        for (let i = 0; i < 3; i++) three.push(await e.paced(3))
        quiet.push(await e.quiet())
        e.resting = true
        return { ms: three.sort((a, b) => a - b)[1], quiet: Math.max(...quiet) }
      })
      let least = Infinity
      for (let i = 0; i < 6; i++) least = Math.min(least, await pages.A.evaluate(async () => { const e = globalThis.engine, q = await e.quiet(); e.resting = true; return q }))
      console.log(`  the fixed work takes ${least.toFixed(2)} ms at its least; a pair counts under ${(least * 1.3).toFixed(2)} ms`)
      for (const [name, at, fov] of await places(pages.A)) {
        for (const p of Object.values(pages)) { await pose(p, at, fov); await p.evaluate(() => { globalThis.engine.resting = false }); await p.waitForTimeout(500); await settle(p); await p.waitForTimeout(500); await p.evaluate(() => { globalThis.engine.resting = true }) }
        const pairs = []
        let tried = 0
        for (; pairs.length < rounds && tried < rounds * 5; tried++) {
          const order = tried % 2 ? ['B', 'A'] : ['A', 'B'], got = {}
          for (const way of order) got[way] = await measure(pages[way])
          least = Math.min(least, got.A.quiet, got.B.quiet)
          if (got.A.quiet < least * 1.3 && got.B.quiet < least * 1.3) pairs.push(got)
        }
        if (!pairs.length) { check(false, `${name}: the GPU was never quiet in ${tried} pairs`); continue }
        const mid = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1], ratios = pairs.map((g) => g.B.ms / g.A.ms).sort((a, b) => a - b)
        const a = mid(pairs.map((g) => g.A.ms)), b = mid(pairs.map((g) => g.B.ms)), r = mid(ratios), spread = Math.max(1 - ratios[0], ratios.at(-1) - 1)
        check(r - 1 <= Math.max(0.03, spread), `${name}: march ${round(a)} ms before, ${round(b)} ms after (${((r - 1) * 100).toFixed(1)}%; pairs lie between ${((ratios[0] - 1) * 100).toFixed(1)}% and ${((ratios.at(-1) - 1) * 100).toFixed(1)}%, ${pairs.length} of ${tried} kept)`)
      }
      for (const [way, p] of Object.entries(pages)) if (p.errors.length) check(false, `${way}: page errors: ${p.errors.slice(0, 3).join(' | ')}`)
      await context.close()
    }
  }

  // ── The look: each weather, a change of it caught halfway, night ──
  if (only.has('look')) {
    console.log('\nlook')
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    // Read back the world on headless Vulkan. Never mirror the timed gate.
    await mirrorPage(context)
    const page = await open(await serve(dist), context, { look: true })
    const [, , up150] = await places(page)
    let view
    const at = async (where, fov) => {
      view = { ...where, fov }
      await pose(page, where, fov)
      await page.waitForTimeout(800)
      await waitForWorld(page)
    }
    // Read the world mirror directly so the DOM controls never enter the PNG or the light measurements.
    const lightOf = async (name) => {
      const { png, ...light } = await page.evaluate(async (wanted) => {
        if (!(await globalThis.__vwMirrorFlush(60_000))) throw Error('No new SF world frame in 60 s')
        const canvas = document.querySelector('body > canvas[data-hw-overlay="mirror"]')
        if (!canvas) throw Error('Missing SF world mirror')
        const { pose: { x, y, z, yaw, pitch }, fov } = globalThis.engine
        const metres = Math.hypot(x - wanted.x, y - wanted.y, z - wanted.z)
        const yawDelta = yaw - wanted.yaw
        if (!(metres < 0.1 && Math.abs(Math.atan2(Math.sin(yawDelta), Math.cos(yawDelta))) < 0.001 &&
              Math.abs(pitch - wanted.pitch) < 0.001 && Math.abs(fov - wanted.fov) < 0.1)) {
          throw Error(`Camera moved before measurement. Wanted ${JSON.stringify(wanted)}, got ${JSON.stringify({ x, y, z, yaw, pitch, fov })}`)
        }
        const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
        let sum = 0, sq = 0, bright = 0, n = 0
        for (let i = 0; i < d.length; i += 16) {
          const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]
          sum += l; sq += l * l; n++
          if (l > 150) bright++
        }
        if (!sum) throw Error('SF world frame is black')
        const mean = sum / n
        return { png: canvas.toDataURL().split(',')[1], mean: Math.round(mean), contrast: Math.round(Math.sqrt(sq / n - mean * mean)), bright: Math.round((bright / n) * 1000) / 10 }
      }, view)
      writeFileSync(join(shots, `${name}.png`), Buffer.from(png, 'base64'))
      return light
    }
    const sky = (w) => page.evaluate((w) => globalThis.engine.realmControls.sky.set(w), w)
    const calm = () => page.waitForFunction(() => !globalThis.engine.realmControls.sky.moving, null, { timeout: 30_000, polling: 100 })
    await at(PARK, 25.05)
    // The banner plane is held where it is out of the park's picture: on its near pass its cloth covers 3% of the
    // sky, and the share of the picture that is bright moved by 1.2 points with where the plane happened to be (#450).
    await page.evaluate(() => { globalThis.engine.hour = 15; const b = globalThis.engine.boards; for (const p of b?.planes ?? (b?.plane ? [b.plane] : [])) p.hold = 0.52 })
    await page.waitForTimeout(1500); await waitForWorld(page)
    const seen = {}
    for (const w of ['clear', 'overcast', 'fog', 'rain']) {
      await sky(w)
      await calm()
      await page.waitForTimeout(1200)
      const m = await page.evaluate(() => { const e = globalThis.engine; return { rain: e.march.rain, cloud: e.march.cloud, fog: e.march.fog, weather: e.realmControls.sky.weather } })
      seen[w] = { ...(await lightOf(w)), ...m }
      console.log(`  ${w}: ${JSON.stringify(seen[w])}`)
      check(m.weather === w, `${w}: the march came round to it (rain ${round(m.rain)}, cloud ${round(m.cloud)}, fog ${round(m.fog)})`)
    }
    check(seen.overcast.mean < seen.clear.mean * 0.9 && seen.overcast.bright < seen.clear.bright * 0.6, `overcast is duller than clear: light ${seen.overcast.mean} against ${seen.clear.mean}, ${seen.overcast.bright}% of it bright against ${seen.clear.bright}%`)
    check(seen.fog.contrast < seen.clear.contrast * 0.85 && seen.fog.mean > seen.clear.mean, `fog whitens and takes the contrast: light ${seen.fog.mean} against ${seen.clear.mean}, contrast ${seen.fog.contrast} against a clear day's ${seen.clear.contrast}`)
    check(seen.rain.rain === 1, 'rain: it rains hard')
    // Fog rolling in, 150 m over the park: caught a few seconds in, the front still on its way east.
    await sky('clear'); await calm()
    // Facing west, where the bank comes from (forward is sin yaw, -cos yaw: west is -pi/2), a little down.
    await at({ ...up150[1], yaw: -Math.PI / 2, pitch: -0.2 }, 70)
    const before = await lightOf('fog-before')
    await sky('fog')
    // Caught when the front is half a kilometre short of the eye (it starts 6 km west): what a time alone catches
    // depends on how fast this page is drawing.
    const began = Date.now()
    await page.waitForFunction(() => { const e = globalThis.engine; return e.march.front - e.pose.x * 10 > -5000 }, null, { timeout: 30_000, polling: 50 })
    const caughtMs = Date.now() - began
    const rolling = await page.evaluate(() => { const e = globalThis.engine; return { fog: e.march.fog, front: e.march.front, eye: e.pose.x * 10, moving: e.realmControls.sky.moving } })
    const mid = await lightOf('fog-rolling-in')
    await calm(); await page.waitForTimeout(1000)
    const whole = await lightOf('fog-from-150m')
    console.log(`  fog rolling in, 150 m up: before ${JSON.stringify(before)}, ${round(caughtMs / 1000, 1)} s in ${JSON.stringify(mid)} (front ${round((rolling.front - rolling.eye) / 10, 0)} m east of the eye), all in ${JSON.stringify(whole)}`)
    // Fog whitens what it reaches: half way in, the light is between the clear picture's and the fogged one's (by at
    // least a point each side), and the contrast is gone only at the end. Contrast alone moves too little before the
    // front arrives to say so.
    check(rolling.moving && rolling.front < 1e8 && mid.mean >= before.mean + 1 && mid.mean <= whole.mean - 1 && whole.contrast < before.contrast, `a change of weather is smooth: ${round(caughtMs / 1000, 1)} s into the fog the front is ${round((rolling.front - rolling.eye) / 10, 0)} m from the eye, the light ${before.mean}, ${mid.mean}, ${whole.mean} and the contrast ${before.contrast}, ${mid.contrast}, ${whole.contrast}`)
    // The hour, glided: halfway there a moment after it was asked for.
    await sky('clear'); await calm()
    await at(PARK, 25.05)
    await page.evaluate(() => globalThis.engine.realmControls.sky.glide(22))
    await page.waitForTimeout(350)
    const halfway = await page.evaluate(() => globalThis.engine.hour)
    await page.waitForFunction(() => globalThis.engine.hour === 22, null, { timeout: 30_000, polling: 100 })
    await page.waitForTimeout(2000); await waitForWorld(page)
    const night = await lightOf('night-park')
    console.log(`  night at the park: ${JSON.stringify(night)}; the hour ${round(halfway)} a third of a second into going from 15 to 22`)
    check(halfway > 15 && halfway < 22, `the hour goes round smoothly: ${round(halfway)} on its way from 15 to 22`)
    check(night.mean < seen.clear.mean * 0.5 && night.bright > 0, `night at the park: light ${night.mean} against the day's ${seen.clear.mean}, ${night.bright}% of it lit windows and lamps`)
    await sky('rain'); await calm(); await page.waitForTimeout(1000)
    await lightOf('night-rain')
    if (page.errors.length) check(false, `page errors: ${page.errors.slice(0, 3).join(' | ')}`)
    await context.close()
  }

  // ── Steady: a still picture holds still ──
  if (only.has('steady')) {
    console.log('\nsteady: the first view at night on a phone, filmed still')
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${(await serve(dist)).url}/sf/index.html?hour=1.7`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 180_000 })
    // The banner plane is held out of the picture, as in the look: its cloth's letters crawl across the sky and are
    // not what is asked about here.
    await page.evaluate(() => { const b = globalThis.engine.boards; for (const p of b?.planes ?? (b?.plane ? [b.plane] : [])) p.hold = 0.52 })
    await settle(page)
    await page.waitForTimeout(2000)
    const taa = await page.evaluate(() => globalThis.engine.taa.enabled)
    const shot = await film(page, 3)
    const webm = join(shots, 'steady-night.webm')
    writeFileSync(webm, shot.webm)
    // Each frame as grey (ffmpeg): a pixel flickers where it moves by more than 20 of 255 in a quarter or more of the
    // steps from one frame to the next. Of what flickers, the largest piece (pixels touching, corners too).
    const size = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', webm], { encoding: 'utf8' })
    const decoded = size.status === 0 ? spawnSync('ffmpeg', ['-v', 'error', '-i', webm, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 30 }) : null
    if (!decoded || decoded.status !== 0) check(false, `steady: the film could not be read (ffprobe and ffmpeg): ${(size.stderr || decoded?.stderr || '').toString().trim()}`)
    else {
      const [w, h] = size.stdout.trim().split(',').map(Number), px = w * h
      // (The first frame aside: the recorder's first is sometimes the page before it drew.)
      const frames = Math.min(91, Math.floor(decoded.stdout.length / px)) - 1, at = (f, i) => decoded.stdout[(f + 1) * px + i]
      const moves = new Uint16Array(px)
      for (let f = 1; f < frames; f++) for (let i = 0; i < px; i++) if (Math.abs(at(f, i) - at(f - 1, i)) > 20) moves[i]++
      const flickers = new Uint8Array(px)
      let flickering = 0
      for (let i = 0; i < px; i++) if (moves[i] >= (frames - 1) / 4) { flickers[i] = 1; flickering++ }
      let largest = 0
      const queue = new Int32Array(px)
      for (let i = 0; i < px; i++) {
        if (!flickers[i]) continue
        let head = 0, tail = 0, n = 0
        queue[tail++] = i; flickers[i] = 0
        while (head < tail) {
          const j = queue[head++], x = j % w, y = (j - x) / w
          n++
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy, k = ny * w + nx
            if (nx >= 0 && nx < w && ny >= 0 && ny < h && flickers[k]) { flickers[k] = 0; queue[tail++] = k }
          }
        }
        largest = Math.max(largest, n)
      }
      // A window or two at the far towers' edge moves with TAA's jitter (a few dozen pixels; 100 with TAA off); the
      // flickering roofs were 735 and 752, of 780 x 1688.
      const most = Math.round(px * 0.0003)
      console.log(`  ${frames} frames of ${w} x ${h}, TAA ${taa ? 'on' : 'off'}: ${flickering} pixels flicker, the largest piece ${largest} (${webm})`)
      check(taa, 'steady: TAA is on, as it is on a phone')
      check(frames >= 40, `steady: the film holds ${frames} frames`)
      check(largest <= most, `steady: nothing larger than ${most} pixels flickers in a still picture (the largest piece ${largest})`)
    }
    if (errors.length) check(false, `steady: page errors: ${errors.slice(0, 3).join(' | ')}`)
    await context.close()
  }
} finally {
  await browser.close()
  for (const s of sites) s.stop()
  back()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
