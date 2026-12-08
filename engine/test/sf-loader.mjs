// The SF realm's loaders, checked (#450, #710, page/loading.html): the folder `node sf/build.mjs` writes, served as
// plain files, opened cold on a throttled link (25 Mbit/s, 40 ms) in Chrome with WebGPU, wide and on an upright phone.
//
//   node test/sf-loader.mjs [--no-build] [--dist dist-sf] [--only fog|podium|postcards]
//
// The fog (`?loader=fog`) fails unless:
//   - no frame of it is blocky: of its picture's 4 x 4 pixel squares, sampled every 0.4 s until the park is shown,
//     never half or more are one flat colour (the owner's fault with the cells it had before, whose first frames were
//     0.93 flat wide and 0.96 on a phone; under the fog 0.19 and 0.31 at worst, the phone's calm sky the most);
//   - the page asks for the one picture its window frames and not the other, and draws it under the fog (the top of
//     the frame, sky over the fog, is opaque);
//   - keys are held while it loads and are the page's once the place is ready, and it is gone within two seconds of that.
// The podium and the postcards (and the podium with no address at all, the one shown unless chosen) fail unless:
//   - its first picture (the podium's poster, the first card) has come within a second of the page's first paint;
//   - the podium's film plays, dropping few of its frames while the page's own thread is busy starting the engine;
//   - it asks for its own framing's files alone (the podium), or for a card only once the one before it has come;
//   - keys are held while it loads and are the page's once ready; it is gone within two seconds of that;
//   - it dissolves into the live picture with no flash: no frame taken during the handoff is darker or lighter than
//     both the reel before it and the live picture after it, by more than a margin.
// The postcards on the phone are opened as chosen in the settings (the game's save), with nothing in the address.
// Every card and film sf/loaders/ lists must be named in the page and written beside it.
// Each visit says how long the place took to be shown, so that the loaders' cost to the page can be compared.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { decodePng } from '../sf/corridor-shots.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const page0 = readFileSync(join(dist, 'sf/index.html'), 'utf8'), files = { wide: /loading-wide-[0-9a-f]+\.webp/.exec(page0)?.[0], upright: /loading-upright-[0-9a-f]+\.webp/.exec(page0)?.[0] }
check(!!files.wide && !!files.upright, `the page names both pictures (${files.wide}, ${files.upright})`)
check(/loader-podium-wide-[0-9a-f]+\.mp4/.test(page0) && /loader-podium-upright-[0-9a-f]+\.mp4/.test(page0), 'the page names the podium\'s films, wide and upright')
check(/loader-card-0-[0-9a-f]+\.webp/.test(page0), 'the page names the postcards')
// Every card and every film, poster and still that sf/loaders/ lists is in the page and beside it (a card missing
// from the build is a black gap in the reel): as many cards as postcards.json has, each file there.
{
  const listed = JSON.parse(readFileSync(join(here, 'sf/loaders/postcards.json'), 'utf8')).cards.length
  const named = [...new Set(page0.match(/loader-(?:card|podium)-[\w-]+?-[0-9a-f]{12}\.(?:webp|mp4)/g) ?? [])]
  const cards = named.filter((f) => f.startsWith('loader-card-')), missing = named.filter((f) => !existsSync(join(dist, 'sf', f)))
  check(cards.length === listed, `the page names every postcard (${cards.length} of ${listed})`)
  check(named.length > listed && !missing.length, `every loader file the page names is beside it (${named.length} named${missing.length ? `; missing ${missing.join(', ')}` : ''})`)
}
const only = arg('only', null)
const back = await turn()
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })

/** One cold visit: how blocky its frames were at worst, which pictures it asked for, and how it left. */
const visit = async (name, view, mobile) => {
  const site = await plain(dist, '127.0.0.1', 0, {})
  const context = await browser.newContext({ viewport: view, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) })
  try {
    const page = await context.newPage(), link = await context.newCDPSession(page)
    await link.send('Network.enable')
    await link.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 25e6 / 8, uploadThroughput: 5e6 / 8 })
    await page.goto(`${site.url}/sf/index.html?loader=fog`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })
    let pressed = false
    // The share of the loader's 4 x 4 squares that are one flat colour, as often as the page lets, until the park is shown.
    const flat = [], until = Date.now() + 120_000
    let drawn = false
    for (;;) {
      if (Date.now() > until) { check(false, `${name}: the park is shown within 120 s`); return }
      const r = await page.evaluate(() => {
        const l = document.getElementById('loading')
        const shown = !l || l.classList.contains('done'), canvas = document.querySelector('#loading canvas')
        if (shown || !canvas?.width) return { shown }
        const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data, W = canvas.width, H = canvas.height
        let same = 0, all = 0
        for (let y = 0; y + 4 <= H; y += 4) for (let x = 0; x + 4 <= W; x += 4) {
          all++
          const o = (y * W + x) * 4
          let one = true
          for (let j = 0; j < 4 && one; j++) for (let i = 0; i < 4; i++) { const q = ((y + j) * W + x + i) * 4; if (d[q] !== d[o] || d[q + 1] !== d[o + 1] || d[q + 2] !== d[o + 2] || d[q + 3] !== d[o + 3]) { one = false; break } }
          if (one) same++
        }
        return { shown, flat: same / all, at: performance.now(), top: d[(2 * W + (W >> 1)) * 4 + 3] }
      })
      if (r.flat !== undefined) flat.push([Math.round(r.at), Math.round(r.flat * 1000) / 1000])
      if (r.top === 255) drawn = true
      if (r.shown) break
      if (!pressed && flat.length === 3) { await page.keyboard.press('Shift'); pressed = true }
      await page.waitForTimeout(250)
    }
    console.log(`  .... ${name}: the place shown at ${await page.evaluate(() => Math.round(performance.now()))} ms`)
    const worst = flat.reduce((m, [, f]) => Math.max(m, f), 0)
    check(flat.length >= 5 && worst < 0.5, `${name}: no frame is blocky (at worst ${worst} of its 4 x 4 squares one flat colour, bound 0.5; ${flat.length} frames)`)
    // (The page says `done` on its next tick after the park is shown.)
    const ready = await page.waitForFunction(() => { const l = document.getElementById('loading'); return !l || l.classList.contains('done') }, null, { timeout: 2000 }).then(() => true, () => false)
    const held = await page.evaluate(() => globalThis.keysHeard)
    await page.keyboard.press('Shift')
    const heard = await page.evaluate(() => globalThis.keysHeard)
    check(pressed && ready && held === 0 && heard === 1, `${name}: a key while it loads is held, and one once it is ready is the page's (${held} heard while loading, ${heard - held} after)`)
    const gone = await page.waitForFunction(() => !document.getElementById('loading'), null, { timeout: 2000 }).then(() => true, () => false)
    check(gone, `${name}: the loader is gone within 2 s of the park being shown`)
    const asked = site.asked.filter((a) => a.path.includes('/sf/loading-')).map((a) => a.path.split('/').pop())
    const wanted = mobile ? files.upright : files.wide, other = mobile ? files.wide : files.upright
    const got = site.asked.some((a) => a.path.endsWith(`/${wanted}`) && a.status === 200)
    check(got && !asked.includes(other), `${name}: asks for its own picture alone (${asked.join(', ') || 'none'}), and has it`)
    check(drawn, `${name}: draws it under the fog`)
  } finally { await context.close(); site.stop() }
}

/** The mean light of a screenshot (0 to 255), every eighth pixel each way. */
const light = (png) => {
  const { width, height, rgb } = decodePng(png)
  let sum = 0, n = 0
  for (let y = 0; y < height; y += 8) for (let x = 0; x < width; x += 8) { const o = (y * width + x) * 3; sum += 0.2126 * rgb[o] + 0.7152 * rgb[o + 1] + 0.0722 * rgb[o + 2]; n++ }
  return sum / n
}

/** How far apart two screenshots of one size are: the mean difference of their channels (0 to 255). */
const apart = (a, b) => {
  const x = decodePng(a).rgb, y = decodePng(b).rgb
  let sum = 0
  for (let i = 0; i < x.length; i++) sum += Math.abs(x[i] - y[i])
  return sum / x.length
}

/**
 * Whether the card (the realm's name, the stage, the bar) is drawn over the reel: its box looked at with the card and
 * without it, everything that moves held still between the two. Under the reel the two are the same picture. (#710:
 * the postcards' cards each stood on a layer of their own, and the first to dissolve in covered the card.)
 */
const cardOnTop = async (page) => {
  const box = await page.evaluate(() => {
    globalThis.heldStill = document.getAnimations().filter((a) => a.playState === 'running')
    for (const a of globalThis.heldStill) a.pause()
    document.querySelector('#loading .reel video')?.pause()
    const r = document.querySelector('#loading .card').getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  })
  const shown = await page.screenshot({ clip: box })
  await page.evaluate(() => { document.querySelector('#loading .card').style.visibility = 'hidden' })
  const hidden = await page.screenshot({ clip: box })
  await page.evaluate(() => {
    document.querySelector('#loading .card').style.visibility = ''
    for (const a of globalThis.heldStill) a.play()
    document.querySelector('#loading .reel video')?.play()
  })
  return apart(shown, hidden)
}

/** One cold visit to a reel (`?loader=<kind>`, or none for the one shown unless chosen): when its first picture came, how its film played, what it asked for, and how it left. */
const reel = async (name, kind, ask, view, mobile, chosen = null) => {
  const site = await plain(dist, '127.0.0.1', 0, {})
  const context = await browser.newContext({ viewport: view, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) })
  // Chosen in the settings: the game's save (page/save.ts) as the settings write it, its `loader` record.
  if (chosen) await context.addInitScript((id) => { if (!localStorage.getItem('voxelwright.save')) localStorage.setItem('voxelwright.save', JSON.stringify({ v: 1, records: { loader: { at: 1, value: { id } } } })) }, chosen)
  try {
    const page = await context.newPage(), link = await context.newCDPSession(page)
    await link.send('Network.enable')
    await link.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 25e6 / 8, uploadThroughput: 5e6 / 8 })
    await page.goto(`${site.url}/sf/index.html${ask}`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })
    const loader = await page.evaluate(() => document.getElementById('loading')?.dataset.loader)
    check(loader === kind, `${name}: the loader is the ${kind} (${loader})`)
    let pressed = false, first = null, film = null, card = null, ready = 0
    const until = Date.now() + 120_000
    for (;;) {
      if (Date.now() > until) { check(false, `${name}: the place is shown within 120 s`); return }
      const r = await page.evaluate(() => {
        const l = document.getElementById('loading')
        const shown = !l || l.classList.contains('done'), video = document.querySelector('#loading .reel video')
        // The first picture: when its bytes had come (the loader shows it as soon as it is decoded), after the first paint.
        const paint = performance.getEntriesByName('first-contentful-paint')[0]?.startTime
        const img = document.querySelector('#loading .reel img')
        const came = img?.complete && img.naturalWidth ? performance.getEntriesByName(img.src)[0]?.responseEnd : undefined
        const q = video?.getVideoPlaybackQuality?.()
        // (Its picture fully in: the film, or the poster or a card dissolved in.)
        const full = !!document.querySelector('#loading .reel video.on') || [...document.querySelectorAll('#loading .reel img')].some((i) => Number(getComputedStyle(i).opacity) > 0.99)
        return { shown, paint, came, full, film: video ? { time: video.currentTime, playing: !video.paused && video.readyState >= 2, total: q?.totalVideoFrames ?? 0, dropped: q?.droppedVideoFrames ?? 0 } : null, at: performance.now() }
      })
      if (first === null && r.came !== undefined && r.paint !== undefined) first = { paint: Math.round(r.paint), came: Math.round(r.came) }
      if (r.film) film = r.film
      if (r.shown) { ready = Math.round(r.at); break }
      if (!pressed && r.at > 1000) { await page.keyboard.press('Shift'); pressed = true }
      if (card === null && r.paint !== undefined && r.full && r.at > 1500) card = await cardOnTop(page)
      await page.waitForTimeout(100)
    }
    // The handoff, looked at: capture dissolve screenshots immediately on `r.shown` before extra CDP evaluations so fast 950 ms dissolves on 3x DPR phones always record >= 3 frames.
    const looks = [light(await page.screenshot())]
    for (let i = 0; i < 12 && (await page.evaluate(() => !!document.getElementById('loading'))); i++) looks.push(light(await page.screenshot()))
    const doneAt = await page.waitForFunction(() => { const l = document.getElementById('loading'); return !l || l.classList.contains('done') }, null, { timeout: 2000, polling: 16 }).then(() => true, () => false)
    const gone = await page.waitForFunction(() => !document.getElementById('loading'), null, { timeout: 2000 }).then(() => true, () => false)
    await page.waitForTimeout(200)
    looks.push(light(await page.screenshot()))
    console.log(`  .... ${name}: the place shown at ${ready} ms`)
    check(!!first && first.came - first.paint < 1000, `${name}: its first picture came within a second of the first paint (painted at ${first?.paint} ms, came at ${first?.came} ms)`)
    check(card !== null && card > 6, `${name}: the card is drawn over the reel (its box ${card?.toFixed(1)} apart with it and without it, at least 6)`)
    if (kind === 'podium') check(!!film && film.time > 1 && film.total > 24 && film.dropped / film.total < 0.1, `${name}: the film plays while the engine starts (at ${film?.time.toFixed(1)} s, ${film?.dropped} of ${film?.total} frames dropped)`)
    const held = await page.evaluate(() => globalThis.keysHeard)
    await page.keyboard.press('Shift')
    const heard = await page.evaluate(() => globalThis.keysHeard)
    check(pressed && doneAt && held === 0 && heard === 1, `${name}: a key while it loads is held, and one once it is ready is the page's (${held} heard while loading, ${heard - held} after)`)
    check(gone, `${name}: the loader is gone within 2 s of the place being shown`)
    const ends = [looks[0], looks[looks.length - 1]], low = Math.min(...ends) - 14, high = Math.max(...ends) + 14
    check(looks.length >= 3 && looks.every((l) => l >= low && l <= high), `${name}: no flash in the handoff (light ${looks.map((l) => Math.round(l)).join(' → ')}, bounds ${Math.round(low)} to ${Math.round(high)})`)
    const asked = site.asked.filter((a) => /\/sf\/load(?:ing|er)-/.test(a.path)).map((a) => a.path.split('/').pop())
    if (kind === 'podium') {
      const mine = mobile ? 'upright' : 'wide', other = mobile ? 'wide' : 'upright'
      check(asked.some((a) => a.startsWith(`loader-podium-${mine}`)) && !asked.some((a) => a.startsWith(`loader-podium-${other}`) || a.startsWith('loading-') || a.startsWith('loader-card')), `${name}: asks for its own framing's films alone (${asked.join(', ')})`)
    } else check(asked.some((a) => a.startsWith('loader-card-0')) && !asked.some((a) => a.startsWith('loader-podium') || a.startsWith('loading-')), `${name}: asks for the cards alone (${asked.join(', ')})`)
  } finally { await context.close(); site.stop() }
}

try {
  if (!only || only === 'fog') {
    await visit('fog, wide (1280 x 720)', { width: 1280, height: 720 }, false)
    await visit('fog, upright phone (390 x 844)', { width: 390, height: 844 }, true)
  }
  if (!only || only === 'podium') {
    await reel('podium, wide (1280 x 720), unchosen', 'podium', '', { width: 1280, height: 720 }, false)
    await reel('podium, upright phone (390 x 844)', 'podium', '?loader=podium', { width: 390, height: 844 }, true)
  }
  if (!only || only === 'postcards') {
    await reel('postcards, wide (1280 x 720)', 'postcards', '?loader=postcards', { width: 1280, height: 720 }, false)
    await reel('postcards, upright phone (390 x 844), chosen in the settings', 'postcards', '', { width: 390, height: 844 }, true, 'postcards')
  }
} finally {
  await browser.close()
  back()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall ok')
process.exit(failures.length ? 1 : 0)
