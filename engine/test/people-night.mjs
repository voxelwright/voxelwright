// The one we play is seen from behind the whole time (#255), and by night, away from the town's lamps, the figure
// read as a silhouette: a dark coat and an almost black head against the street. People are lit by the bodies' f32
// copy of the marcher's light; once its night fill became the world's (eb16f00d: a car by night glowed its own red),
// nothing lit a person but the lamps and the sky's small fill.
//
// In the real page (Chrome, WebGPU), on foot, from the chase camera, on a street of the town mid-block, away from
// its lamps:
//   - the body is what the picture loses when the people are not drawn, inside the box round its feet and head;
//   - by night its mean luminance (linear) is over a floor: a figure, its form and its clothes, not a cut-out;
//   - by night it stays well under the same body by day, and its brightest pixels (skin, an edge) stay low: readable,
//     not glowing.
//
//   node test/people-night.mjs [--out dir]
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { arg, shotBuffer, start, still } from './kit.mjs'
import { mirrorPage } from './lib/mirror.ts'

/** eb16f00d, before (#255): by night the body mid-block averaged 0.0048 and 0.0049 (linear luminance, two runs), the
 * street round it 0.0095, the body by day 0.031. After, with a person's own night light (people.ts): 0.0094 to 0.0096,
 * 0.30 of its luminance by day, and its brightest pixels (the 99th percentile of the brightest channel: the neck, a
 * hand, an edge) 0.12, against 0.21 by day. */
const NIGHT_BODY = 0.0075, NIGHT_MOST = 0.45, NIGHT_TOP = 0.16

const out = arg('out', '') && resolve(arg('out', ''))
if (out) mkdirSync(out, { recursive: true })
const { city, check, finish } = await start()

try {
  const page = await city('people=0&fire=0&sound=0&music=0&traffic=0&scale=1', { size: [1280, 720], dpr: 1, beforeGoto: (p) => mirrorPage(p.context()) })
  await still(page)
  await page.evaluate(() => globalThis.engine.avatar.use('resident-01-tech-founder'))
  await page.waitForFunction(() => globalThis.engine.avatar?.status().playerAvatar === 'resident-01-tech-founder', null, { timeout: 60_000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #where, #realm, #first, #drive-hud { display: none !important }' }).catch(() => {})
  // A street cell of the town where the nine lamps of a block (city.rs; march-shade.ts) add least: their pool on the
  // street, by the world's rule, a tenth of one under its lamp or less.
  const spot = await page.evaluate(() => {
    const e = globalThis.engine
    const lamps = [[23, 9], [131, 23], [9, 117], [117, 131], [369, 35], [673, 105], [977, 35], [35, 361], [105, 581]]
    const pool = (x, z) => {
      const bx = ((x % 1280) + 1280) % 1280, bz = ((z % 800) + 800) % 800
      let p = 0
      for (const [lx, lz] of lamps) { let dx = Math.abs(bx - lx), dz = Math.abs(bz - lz); dx = Math.min(dx, 1280 - dx); dz = Math.min(dz, 800 - dz); p += 1 / (1 + (dx * dx + dz * dz) / 6400) }
      return p * p
    }
    let best = null
    for (let x = 300; x < 1300; x += 4) for (let z = 3700; z < 4500; z += 4) {
      const gy = Math.round(e.ground(x / 10, z / 10) * 10)
      if ((e.kind(x, gy, z) & 15) !== 6) continue
      // Room to stand and to be seen: nothing over the street for 4 m around.
      let open = true
      for (const [dx, dz] of [[0, 0], [40, 0], [-40, 0], [0, 40], [0, -40]]) for (const dy of [2, 10, 20]) if ((e.kind(x + dx, gy + dy, z + dz) & 15) !== 0) open = false
      if (!open) continue
      const p = pool(x, z)
      if (!best || p < best.p) best = { x, z, p }
    }
    return best
  })
  check(!!spot && spot.p < 0.15, `a street mid-block, away from the lamps: ${spot ? `${spot.x}, ${spot.z}, the lamps' pool ${spot.p.toFixed(3)}` : 'none found'}`)
  await page.evaluate(({ x, z }) => {
    const e = globalThis.engine
    Object.assign(e.pose, { x: x / 10, z: z / 10, y: e.ground(x / 10, z / 10) + 3, yaw: Math.PI / 2, pitch: -0.15 })
    e.hour = 12
    e.me.walk(true)
  }, spot)
  await page.waitForFunction(() => { const f = globalThis.engine.me.feet; return f && f.speed < 1 }, null, { timeout: 20_000 })
  await still(page, { sun: true }).catch(() => {})
  // Wait for the character GI ambient probe pipeline to finish compiling so both day and night measure the live GI path.
  await page.waitForFunction(() => (globalThis.engine.avatar?.status().giProbed ?? 0) > 0, null, { timeout: 20_000 })
  await page.waitForTimeout(1500)

  const waitFrames = (n) => page.evaluate(async (k) => { for (let i = 0; i < k; i++) await new Promise((r) => requestAnimationFrame(r)) }, n)
  const shot = async (name) => { await waitFrames(15); const png = await shotBuffer(page); if (out) writeFileSync(`${out}/${name}.png`, png); return png.toString('base64') }
  const pair = async (name) => {
    const lit = await shot(name)
    await page.evaluate(() => globalThis.engine.off.add('people'))
    const bare = await shot(`${name}-bare`)
    await page.evaluate(() => globalThis.engine.off.delete('people'))
    return [lit, bare]
  }
  // The body's box in the picture: its feet, a figure's height over them and its width round them, through the view.
  const box = await page.evaluate(() => {
    const e = globalThis.engine, v = e.view(), f = e.me.feet?.at
    if (!f) return null
    const eye = [e.pose.x * 10, e.pose.y * 10, e.pose.z * 10], xs = [], ys = []
    for (const dx of [-4, 4]) for (const dz of [-4, 4]) for (const dy of [0, 19]) {
      const p = [f[0] + dx - eye[0], f[1] + dy - eye[1], f[2] + dz - eye[2]], dot = (a) => a[0] * p[0] + a[1] * p[1] + a[2] * p[2], d = dot(v.forward)
      xs.push((0.5 + dot(v.right) / (d * v.tanHalf * (innerWidth / innerHeight)) / 2) * innerWidth)
      ys.push((0.5 - dot(v.up) / (d * v.tanHalf) / 2) * innerHeight)
    }
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) }
  })
  check(!!box && box.right - box.left > 40, `the body's box in the picture: ${box ? [box.left, box.top, box.right, box.bottom].map(Math.round).join(', ') : 'none'}`)
  const day = await pair('day')
  await page.evaluate(() => { globalThis.engine.hour = 22 })
  await still(page, { sun: true }).catch(() => {})
  await waitFrames(60)
  const night = await pair('night')

  const m = await page.evaluate(async ([box, day, dayBare, night, nightBare]) => {
    const read = async (png) => { const b = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), c = new OffscreenCanvas(b.width, b.height).getContext('2d'); c.drawImage(b, 0, 0); return c.getImageData(0, 0, b.width, b.height) }
    const [a, az, n, nz] = await Promise.all([day, dayBare, night, nightBare].map(read)), w = a.width, h = a.height
    const linear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
    // The body: by day, what goes with the people off, in its box (its shadow on the street lies outside it, mostly).
    const body = []
    for (let y = Math.max(0, Math.floor(box.top)); y < Math.min(h, box.bottom); y++) for (let x = Math.max(0, Math.floor(box.left)); x < Math.min(w, box.right); x++) {
      const i = (y * w + x) * 4, d = a.data, z = az.data
      if (Math.abs(d[i] - z[i]) + Math.abs(d[i + 1] - z[i + 1]) + Math.abs(d[i + 2] - z[i + 2]) > 40) body.push(i)
    }
    const stats = (p) => {
      let lum = 0, peak = 0
      const peaks = []
      for (const i of body) {
        const r = linear(p.data[i]), g = linear(p.data[i + 1]), b = linear(p.data[i + 2])
        lum += 0.2126 * r + 0.7152 * g + 0.0722 * b; peak += Math.max(r, g, b); peaks.push(Math.max(r, g, b))
      }
      peaks.sort((x, y) => x - y)
      // The brightest of it: the 99th percentile of each pixel's brightest channel (a neck, a hand, an edge).
      return { lum: lum / Math.max(body.length, 1), peak: peak / Math.max(body.length, 1), top: peaks[Math.floor(peaks.length * 0.99)] ?? 0 }
    }
    // The street round it by night, for scale: the middle of the picture with the people off.
    let street = 0, count = 0
    for (let y = Math.floor(h * 0.4); y < h * 0.95; y += 2) for (let x = Math.floor(w * 0.3); x < w * 0.7; x += 2) {
      const i = (y * w + x) * 4
      street += 0.2126 * linear(nz.data[i]) + 0.7152 * linear(nz.data[i + 1]) + 0.0722 * linear(nz.data[i + 2]); count++
    }
    return { pixels: body.length, day: stats(a), night: stats(n), street: street / count }
  }, [box, ...day, ...night])
  console.log(`  the body over ${m.pixels} pixels: by day luminance ${m.day.lum.toFixed(4)} (brightest ${m.day.peak.toFixed(4)}), by night ${m.night.lum.toFixed(4)} (brightest ${m.night.peak.toFixed(4)}, its 99th percentile ${m.night.top.toFixed(4)}, by day ${m.day.top.toFixed(4)}); the street round it by night ${m.street.toFixed(4)}`)
  check(m.pixels > 4000, `the body is found in the chase camera's picture (${m.pixels} pixels)`)
  check(m.night.lum >= NIGHT_BODY, `by night the body reads as a figure: its mean luminance ${m.night.lum.toFixed(4)} (linear, at least ${NIGHT_BODY}), the street round it ${m.street.toFixed(4)}`)
  check(m.night.lum <= NIGHT_MOST * m.day.lum, `and it does not glow: ${(m.night.lum / m.day.lum).toFixed(2)} of its luminance by day (at most ${NIGHT_MOST})`)
  check(m.night.top <= NIGHT_TOP, `nor does skin or an edge: the brightest of it by night ${m.night.top.toFixed(3)} (99th percentile of the brightest channel, linear, at most ${NIGHT_TOP}; by day ${m.day.top.toFixed(3)})`)
} catch (e) { check(false, `the page: ${e.message}`) }
await finish('people-night')
