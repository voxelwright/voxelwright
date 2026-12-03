// The car one drives, from the chase camera, has a clean roof and clean tinted glass (#255). The fine car (living.ts
// `fineCar`, the coupe of car-sculpt.ts) is a stair of 2.5 cm cells lit by smooth normals (#38). Its roof was speckled
// dark red on pink: each riser, seen low, was lit half by its own square normal and mirrored the street. Its rear
// window was flecked with white dashes and lit seats: every pane face behind the nearest one (the side of each jag
// of a pane curved across the car, the far windows' insides) tinted the picture and added its mirror again.
//
// Checked in the real page (Chrome, WebGPU), at noon, mounted, from the chase camera, against the same picture with
// the pieces off (which pixels are the car):
//   - roof specks: blobs of a few pixels whose redness stands out from the paint round them (a 7 x 7 median), in the
//     paint of the top of the car, away from the paint's edges; a long thin line (where the roof meets the glass)
//     is not a speck;
//   - glass flecks: the same in the brightness of the rear window, measured against the brightness round it, so a
//     darker tint alone does not pass it;
//   - the glass is tinted: with mirrors off (a pane then only tints), the cabin through the rear window is dark.
//
//   node test/car-speckle.mjs [--out dir]
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MIRRORS } from '../page/march.ts'
import { arg, shotBuffer, start, still } from './kit.mjs'

/** Most blobs a 10,000 pixels, and how bright the cabin may be through the glass: fe899a7f had 13 on the roof, 17.7 on
 * the glass and 0.145 through it; the fix, 4.8, 7.9 and 0.054. */
const ROOF_MOST = 8, GLASS_MOST = 12, CABIN_MOST = 0.09

const out = arg('out', '') && resolve(arg('out', ''))
if (out) mkdirSync(out, { recursive: true })
const kit = await start()
try {
  const page = await kit.city('people=0&fire=0&sound=0&music=0&living=finecar&hour=12&scale=1&seat=1&traffic=0', { size: [1280, 720], dpr: 2 })
  // (Its look is drawn square at once and smooth once the worker has made its smooth faces: main.ts `smoothen`.)
  await page.waitForFunction(() => { const e = globalThis.engine; const t = e?.alive?.things?.[0]; return !!t && e.alive.where(t) && e.bodies === 0 && e.alive.look(t).parts.some((p) => p.cell > 0) && e.smoothing?.() === 0 }, null, { timeout: 90_000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #where, #realm, #first { display: none !important }' }).catch(() => {})
  await page.evaluate(() => { const e = globalThis.engine; e.alive.mount(e.alive.things[0]) })
  await page.waitForFunction(() => globalThis.engine.alive.riding, null, { timeout: 10_000 })
  await page.waitForTimeout(2500)
  await still(page, { sun: true }).catch(() => {})
  await page.waitForTimeout(1500)
  const shot = async (name) => { await page.waitForTimeout(700); const png = await shotBuffer(page); if (out) writeFileSync(`${out}/${name}.png`, png); return png.toString('base64') }
  const car = await shot('car')
  await page.evaluate(() => globalThis.engine.off.add('pieces'))
  const bare = await shot('bare')
  await page.evaluate(() => globalThis.engine.off.delete('pieces'))
  // With mirrors off (shift M) a pane only tints: what shows through the rear window is the cabin as the glass lets it through.
  await page.evaluate((MIRRORS) => { globalThis.engine.flags &= ~MIRRORS }, MIRRORS)
  const through = await shot('through')
  await page.evaluate((MIRRORS) => { globalThis.engine.flags |= MIRRORS }, MIRRORS)
  const m = await page.evaluate(async ([car, bare, through]) => {
    const read = async (png) => { const b = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), c = new OffscreenCanvas(b.width, b.height).getContext('2d'); c.drawImage(b, 0, 0); return c.getImageData(0, 0, b.width, b.height) }
    const [a, z, t] = await Promise.all([car, bare, through].map(read)), w = a.width, h = a.height, d = a.data
    const L = (data, i) => (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) / 255
    // The car: its red paint, which goes with the pieces off, in the middle of the picture where the chase camera
    // holds it (not its shadow, its wheels or its driver, which stay or change with it). Its edges by percentiles,
    // so a few red pixels of something else do not stretch it.
    const xs = [], ys = []
    for (let y = Math.floor(h * 0.35); y < h * 0.95; y++) for (let x = Math.floor(w * 0.3); x < w * 0.7; x++) {
      const i = (y * w + x) * 4
      if (Math.abs(L(d, i) - L(z.data, i)) > 0.04 && d[i] > 1.5 * d[i + 1] && d[i] > 90) { xs.push(x); ys.push(y) }
    }
    xs.sort((p, q) => p - q); ys.sort((p, q) => p - q)
    const at = (v, f) => v[Math.min(v.length - 1, Math.floor(v.length * f))] ?? 0
    const x0 = at(xs, 0.005), x1 = at(xs, 0.995), y0 = at(ys, 0.002), y1 = at(ys, 0.998)
    const W = x1 - x0, H = y1 - y0
    const box = (l, t, r, b) => [Math.round(x0 + l * W), Math.round(y0 + t * H), Math.round(x0 + r * W), Math.round(y0 + b * H)]
    const median = (v, bw, bh, k) => {
      const o = new Float32Array(v.length), r = k >> 1, win = []
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        win.length = 0
        for (let j = Math.max(0, y - r); j <= Math.min(bh - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(bw - 1, x + r); i++) win.push(v[j * bw + i])
        win.sort((p, q) => p - q)
        o[y * bw + x] = win[win.length >> 1]
      }
      return o
    }
    // Blobs of flagged pixels (touching, eight ways) of three pixels or more, no more than three times as long as wide.
    const blobs = (flag, bw, bh) => {
      const seen = new Uint8Array(flag.length)
      let n = 0
      for (let s = 0; s < flag.length; s++) {
        if (!flag[s] || seen[s]) continue
        let size = 0, lx = bw, hx = 0, ly = bh, hy = 0
        const stack = [s]; seen[s] = 1
        while (stack.length) {
          const p = stack.pop(), x = p % bw, y = (p / bw) | 0
          size++; lx = Math.min(lx, x); hx = Math.max(hx, x); ly = Math.min(ly, y); hy = Math.max(hy, y)
          for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
            const X = x + i, Y = y + j, q = Y * bw + X
            if (X >= 0 && Y >= 0 && X < bw && Y < bh && flag[q] && !seen[q]) { seen[q] = 1; stack.push(q) }
          }
        }
        const bwid = hx - lx + 1, bhei = hy - ly + 1
        if (size >= 3 && Math.max(bwid, bhei) <= 3 * Math.min(bwid, bhei)) n++
      }
      return n
    }
    // The roof: the top sixth of the car. Paint is what is clearly red; its core keeps two pixels from any edge.
    const [rl, rt, rr, rb] = box(0.12, 0, 0.88, 0.17), rw = rr - rl, rh = rb - rt
    const red = new Float32Array(rw * rh), paint = new Uint8Array(rw * rh)
    for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
      const i = ((rt + y) * w + rl + x) * 4, R = d[i] / 255, G = d[i + 1] / 255
      red[y * rw + x] = (R - G) / Math.max(R, 1e-3)
      paint[y * rw + x] = R > 1.3 * G && R > 0.3 ? 1 : 0
    }
    const core = new Uint8Array(rw * rh)
    for (let y = 2; y < rh - 2; y++) for (let x = 2; x < rw - 2; x++) {
      let all = 1
      for (let j = -2; j <= 2 && all; j++) for (let i = -2; i <= 2; i++) if (!paint[(y + j) * rw + x + i]) { all = 0; break }
      core[y * rw + x] = all
    }
    const redMid = median(red, rw, rh, 7), roofFlag = new Uint8Array(rw * rh)
    for (let p = 0; p < roofFlag.length; p++) roofFlag[p] = core[p] && Math.abs(red[p] - redMid[p]) > 0.08 ? 1 : 0
    // The rear window: from just under the roof to under halfway down the car, its middle two thirds across.
    const [gl, gt, gr, gb] = box(0.19, 0.13, 0.81, 0.46), gw = gr - gl, gh = gb - gt
    const lum = new Float32Array(gw * gh)
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) lum[y * gw + x] = L(d, ((gt + y) * w + gl + x) * 4)
    const lumMid = median(lum, gw, gh, 3), glassFlag = new Uint8Array(gw * gh)
    for (let p = 0; p < glassFlag.length; p++) glassFlag[p] = Math.abs(lum[p] - lumMid[p]) > 0.15 * Math.max(lumMid[p], 0.05) ? 1 : 0
    // How bright the cabin is through the rear window with mirrors off: its middle (median) brightness.
    const seen = []
    for (let y = gt; y < gb; y++) for (let x = gl; x < gr; x++) seen.push(L(t.data, (y * w + x) * 4))
    seen.sort((p, q) => p - q)
    return { car: [x0, y0, W, H], roof: blobs(roofFlag, rw, rh) / (rw * rh) * 1e4, roofPaint: core.reduce((s, v) => s + v, 0), glass: blobs(glassFlag, gw, gh) / (gw * gh) * 1e4, cabin: seen[seen.length >> 1] }
  }, [car, bare, through])
  console.log(`  the car at ${m.car.join(', ')} (x, y, width, height in pixels)`)
  kit.check(m.car[2] > 200 && m.car[3] > 150 && m.roofPaint > 2000, `the car is found in the chase camera's picture, with ${m.roofPaint} pixels of roof paint`)
  kit.check(m.roof <= ROOF_MOST, `its roof has ${m.roof.toFixed(1)} specks a 10,000 pixels (at most ${ROOF_MOST})`)
  kit.check(m.glass <= GLASS_MOST, `its rear window has ${m.glass.toFixed(1)} flecks a 10,000 pixels (at most ${GLASS_MOST})`)
  kit.check(m.cabin <= CABIN_MOST, `its rear window is tinted: the cabin through it, mirrors off, is ${m.cabin.toFixed(3)} bright (at most ${CABIN_MOST})`)
} catch (e) { kit.check(false, `the page: ${e.message}`) }
await kit.finish('car-speckle')
