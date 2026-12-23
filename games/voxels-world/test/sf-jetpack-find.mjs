// The jetpack found in the real city (#2451), as a player does it: the page in Chrome over a built San Francisco, with
// real keys. Its strobe is seen from the bridge's roadway; one walks up to the case on the tower's balcony, takes it, and
// it is kept over a reload, its strobe out; stepping off and lighting it flies; run into the tower at speed it goes out
// and throws its wearer, who lives. Without it, the fly key does nothing.
//
//   node games/voxels-world/test/sf-jetpack-find.mjs --dist <built SF> [--shots folder] [--query "a=1"]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, here, launchChrome, shotBuffer, turn } from '../../../engine/test/kit.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.mjs'
import { overlay } from '../../../engine/test/sf-overlay.mjs'
import { PROFILES } from '../../../engine/test/play-gate.mjs'
import { at as at_, onDeck } from './lib/jetpack-case.mjs'

const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
const shots = arg('shots', '') ? resolve(arg('shots', '')) : ''
if (shots) mkdirSync(shots, { recursive: true })
/** The case's foot (m), the way it faces, and the way out over the bay from it. */
const foot = at_.at.map((v) => v / 10), [fx, fz] = at_.front, out = [fz, -fx]
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const done = await turn()
const served = await overlay(dist, here)
const browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
try {
  const context = await browser.newContext({ ...PROFILES.desktop, bypassCSP: true })
  await context.addInitScript(() => { try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'high', autoDetect: false })) } catch { /* the page detects */ } })
  await mirrorPage(context)
  const page = await context.newPage(), errors = []
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
  /** `look` in the address: yaw from north, clockwise, and pitch, in degrees. */
  const turned = ([x, y, z]) => [Math.atan2(x, -z), Math.atan2(y, Math.hypot(x, z))].map((v) => (v * 180 / Math.PI).toFixed(2)).join()
  /** Opens the city with the player at `from` (m), looking along `look`. */
  async function stand(from, look) {
    const url = new URL(`${served.url}/sf/index.html`)
    for (const [k, v] of Object.entries({ intro: '0', first: '0', walk: '1', sound: '0', hour: '17.8', weather: 'clear', at: from.map((v) => v.toFixed(2)).join(), look: turned(look) })) url.searchParams.set(k, v)
    for (const [k, v] of new URLSearchParams(arg('query', ''))) url.searchParams.set(k, v)
    await page.goto(url.href)
    await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.me && !document.querySelector('#loading')), null, { timeout: 180_000 })
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error('the city failed as it started')
    const resume = page.getByRole('button', { name: /^Resume$/ })
    if (await resume.isVisible()) await resume.click()
    await page.waitForFunction(() => globalThis.engine.me.feet && !globalThis.engine.me.aloft, null, { timeout: 30_000 }).catch(() => {})
    await page.waitForTimeout(1500)
  }
  let n = 0
  const shot = async (name) => { if (shots) await shotBuffer(page).then((png) => writeFileSync(join(shots, `${String(n++).padStart(2, '0')}-${name}.png`), png)).catch((e) => console.log(`  (no picture: ${e.message.slice(0, 120)})`)) }
  const state = () => page.evaluate(() => { const e = globalThis.engine, f = e.me.feet; return { feet: f?.at.map((v) => Math.round(v) / 10), aloft: e.me.aloft, lift: e.me.lift, jet: e.me.jet.on, stalled: e.me.jet.stalled, speed: e.me.jet.speed / 10, says: document.body.innerText.includes('Take the jetpack'), canopy: e.me.canopy } })

  /** Along the bay side's sidewalk (engine/sf/landmark-baker/src/bridge.rs), and round into the balcony before the case: m along the bridge, and out. */
  const TOWER = 640, WALK = 12.3, up = (p) => [p[0], p[1] + 1.9, p[2]], from = (p) => { const d = [foot[0] - p[0], foot[1] + 1.4 - p[1], foot[2] - p[2]], long = Math.hypot(...d); return d.map((v) => v / long) }
  // From the sidewalk, a hundred metres short of the tower.
  const far = up(onDeck(TOWER - 100, WALK))
  await stand(far, from(far))
  const stood = await state()
  check(!stood.aloft && Math.abs(stood.feet[1] - onDeck(TOWER - 100, WALK)[1]) < 0.6, `one stands on the bridge (${stood.feet})`)
  /**
   * How many pixels about the middle of the picture, where the look goes, blink as the strobe does: 4 to 8 times in 5 s
   * (it flashes twice every 1.6 s) and dark most of the time. A car going by lights a pixel once or twice, and an edge
   * that flickers does it dozens of times: neither is counted, and `other` says how many of them there were. The strobe
   * lights about 740 in plain sight and 70 behind one of the bridge's ropes; without it 0 to 2 blink so by chance.
   */
  const blinking = (name) => page.evaluate(() => new Promise((done) => {
    const c = document.querySelector('body > canvas[data-hw-overlay="mirror"]'), w = Math.round(c.width * 0.16), h = Math.round(c.height * 0.16), from = performance.now(), frames = []
    const paper = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })
    const look = () => {
      paper.drawImage(c, (c.width - w) / 2, (c.height - h) / 2, w, h, 0, 0, w, h)
      frames.push(paper.getImageData(0, 0, w, h).data)
      if (performance.now() - from < 5000) return requestAnimationFrame(look)
      const light = (d, i) => (d[i * 4] + d[i * 4 + 1]) / 2, lit = new Uint16Array(frames.length), here = []
      let other = 0
      for (let i = 0; i < w * h; i++) {
        let least = 255, rises = 0, on = false, frames_ = 0
        for (const d of frames) least = Math.min(least, light(d, i))
        for (const d of frames) { const up = light(d, i) - least; if (!on && up > 70) { on = true; rises++ } else if (on && up < 30) on = false; if (on) frames_++ }
        if (rises >= 4 && rises <= 8 && frames_ < frames.length * 0.35) here.push([i, least]); else if (rises) other++
      }
      frames.forEach((d, f) => { for (const [i, least] of here) if (light(d, i) - least > 70) lit[f]++ })
      const best = lit.indexOf(Math.max(...lit)), out = document.createElement('canvas')
      out.width = w; out.height = h; out.getContext('2d').putImageData(new ImageData(frames[best], w, h), 0, 0)
      done({ frames: frames.length, pixels: here.length, other, picture: out.toDataURL().split(',')[1] })
    }
    look()
  })).then((seen) => { if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from(seen.picture, 'base64')); return seen })
  await page.waitForTimeout(1500)
  const seen = await blinking('strobe')
  check(seen.pixels >= 200, `its strobe is seen from there (${seen.pixels} pixels blink as it does, ${seen.other} otherwise, ${seen.frames} frames)`)
  await shot('from-the-sidewalk-far')
  await page.keyboard.press('KeyB')
  await page.waitForTimeout(400)
  const without = await state()
  check(without.lift === null && !without.jet && !without.aloft, `without it the fly key does nothing (${JSON.stringify(without)})`)

  // Up the sidewalk and round into the balcony, on foot.
  const near = up(onDeck(TOWER - 15, WALK)), round = [onDeck(TOWER - 9.2, WALK), onDeck(TOWER - 9.2, 15.2), foot]
  /** Walks through these places with W, the look turned to the next, until the last is two metres off or `until` seconds have gone. */
  const walk = async (way, until = 12) => {
    await page.evaluate((way) => {
      let leg = 0
      const e = globalThis.engine
      globalThis.__walked = false
      e.watch(() => {
        if (globalThis.__walked || !e.me.feet) return
        const p = e.me.feet.at.map((v) => v / 10), d = Math.hypot(way[leg][0] - p[0], way[leg][2] - p[2])
        if (leg < way.length - 1 ? d < 0.5 : d < 1.9) { if (++leg >= way.length) { globalThis.__walked = true; return } }
        const yaw = Math.atan2(way[leg][0] - p[0], -(way[leg][2] - p[2]))
        e.pose.yaw += Math.atan2(Math.sin(yaw - e.pose.yaw), Math.cos(yaw - e.pose.yaw)) * 0.25
        e.pose.pitch += (-0.16 - e.pose.pitch) * 0.1
      })
    }, way)
    await page.keyboard.down('KeyW')
    const there = await page.waitForFunction(() => globalThis.__walked, null, { timeout: until * 1000 }).then(() => true, () => false)
    await page.keyboard.up('KeyW')
    await page.evaluate(() => { globalThis.__walked = true })
    return there
  }
  await stand(near, from(near))
  const came = await state()
  check(came.feet && Math.abs(came.feet[1] - foot[1]) < 0.35 && !came.says, `from the sidewalk, 8 m off, it is not offered (${came.feet}, the case's foot at ${foot.map((v) => v.toFixed(1))})`)
  await shot('from-the-sidewalk')
  const walked = await walk(round) && await page.waitForFunction(() => document.body.innerText.includes('Take the jetpack'), null, { timeout: 3000 }).then(() => true, () => false)
  await page.waitForTimeout(700)
  check(walked, `walking up to it, it is offered (${JSON.stringify(await state())})`)
  await shot('offered')
  await page.keyboard.press('KeyE')
  await page.waitForTimeout(250)
  await shot('taken')
  await page.waitForTimeout(1200)
  const taken = await state()
  check(taken.lift === 'jet' && !taken.says, `E takes it (${JSON.stringify(taken)})`)
  await shot('worn')

  // Off the edge over the bay, fall, light it, and away.
  await page.evaluate(([x, z]) => { const p = globalThis.engine.pose; p.yaw = Math.atan2(x, -z); p.pitch = -0.12 }, out)
  await page.waitForTimeout(500)
  await page.keyboard.press('KeyB')
  await page.waitForTimeout(150)
  await shot('lit')
  await page.waitForTimeout(700)
  await shot('hovering')
  await page.keyboard.down('KeyW')
  for (let i = 0; i < 4; i++) { await page.waitForTimeout(900); await shot('away') }
  const away = await state()
  check(away.jet && away.speed > 40, `lit, it flies out over the bay (${away.speed.toFixed(0)} m/s)`)

  // Round, and into the tower's leg at speed, so high over the balcony that there is time to light it again: 45 m is 3 s of falling.
  await page.evaluate(([x, y, z]) => {
    const e = globalThis.engine, S = (globalThis.__hit = { events: [], on: true }), was = e.me.onJet
    e.me.onJet = (event, speed) => { was?.(event, speed); S.events.push({ event, speed: speed / 10 }) }
    e.watch(() => {
      if (!S.on || !e.me.feet) return
      const p = e.me.feet.at.map((v) => v / 10), yaw = Math.atan2(x - p[0], -(z - p[2])), d = Math.hypot(x - p[0], z - p[2])
      e.pose.yaw += Math.atan2(Math.sin(yaw - e.pose.yaw), Math.cos(yaw - e.pose.yaw)) * 0.12
      e.pose.pitch += (Math.atan2(y - p[1], d) - e.pose.pitch) * 0.12
    })
  }, [foot[0] - fx * 8, foot[1] + 45, foot[2] - fz * 8])
  const hit = await page.waitForFunction(() => globalThis.__hit.events.find((e) => e.event === 'crashed'), null, { timeout: 20_000, polling: 30 }).then((h) => h.jsonValue(), () => null)
  await page.evaluate(() => { globalThis.__hit.on = false })
  await page.keyboard.up('KeyW')
  const thrown = await state()
  // (One picture: each takes a second or more on a busy machine, and who is thrown is falling meanwhile.)
  await shot('thrown')
  check(hit && !thrown.jet, `run into the tower at ${hit?.speed?.toFixed(0)} m/s it goes out (${JSON.stringify(thrown)})`)
  await page.waitForFunction(() => !(globalThis.engine.me.jet.stalled > 0), null, { timeout: 5000 }).catch(() => {})
  await page.keyboard.press('KeyB')
  await page.waitForTimeout(500)
  const again = await state()
  check(again.jet && Math.hypot(again.feet[0] - foot[0], again.feet[2] - foot[2]) < 200, `its wearer lives, and it lights again (${JSON.stringify(again)})`)
  await shot('lit-again')

  await stand(near, from(near))
  const back = await state()
  check(back.lift === 'jet', 'after a reload it is still theirs')
  const again_ = await walk(round)
  await page.waitForTimeout(600)
  check(again_ && !(await state()).says, 'and the case stands empty')
  await shot('empty-case')
  // From where the strobe was seen, next to nothing blinks like it now: it is the strobe that was counted.
  await stand(far, from(far))
  await page.waitForTimeout(1500)
  const dark = await blinking('strobe-gone')
  check(dark.pixels < 5, `and its strobe is out (${dark.pixels} pixels blink as it did, ${dark.other} otherwise, ${dark.frames} frames)`)
  check(!errors.length, `the page threw nothing (${errors.slice(0, 3)})`)
} finally {
  await browser.close().catch(() => {})
  await served.stop?.()
  await done?.()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
