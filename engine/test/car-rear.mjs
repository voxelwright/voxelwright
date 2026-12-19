// The car one drives is seen from behind the whole time (#255), and beside a photograph of a real coupe from behind
// its tail read as a voxel stand-in: no tail lamps (a strip of red lamp in red paint, 4.5 cm high), no badge, no
// valance, small pipes, a roof that mirrored the sky lilac from the chase camera, and teeth of paint standing into
// the rear glass.
//
// Without a page, on the coupe's cells (page/car-sculpt.ts, the same shape fine.rs `sculpt_coupe` makes):
//   - the script and the core make the same cells;
//   - seen from behind, each side has a red tail lamp lens at least 9 cm high, and lamps are left
//     when the look is made four times coarser (a coupe in traffic);
//   - a chrome badge between the lamps, a black valance across the tail under the bumper, two pipes;
//   - seen from behind and above, no paint touches the rear glass (a black band rings it).
// In the real page (Chrome, WebGPU), mounted, from the chase camera:
//   - the roof's colour is read as HSL saturation and hue, as the photograph is measured;
//   - at noon and at five (when the coat turned it lilac), the roof keeps its red;
//   - at night each tail lamp glows as a round lens, not a strip, and over more while the brakes are held;
//   - at night the paint away from the lamps is dark, as the street it stands in is, braking or not.
//
// Without a page, on the car factory (#2095): car-local builds the rear hardware, and badge.py's per-car placement and
// its night reflectance hold (needs the assembler's Python).
//
//   node test/car-rear.mjs [--out dir]
//   node test/car-rear.mjs --cpu     only the factory checks above, without a browser
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { coarser, COUPE_KINDS, GT_COUPE, sculptCoupe, sculptCoupeScript } from '../page/car-sculpt.ts'
import { arg, start, still } from './kit.mjs'

/** 6a7b58a6, before (#255): lamps 0.05 m high, none left four times coarser, no badge, pipes 0.075 m across, a valance
 * over 71 % of the tail, 162 cells of paint at the rear glass; a roof of saturation 0.48 at hue 350 degrees at noon
 * and 0.18 at 315 (lilac) at five; at night a lit strip each side, 0.09 to 0.22 as high as wide. After: 0.10 m, 2,
 * 14 cells, 0.125 m, 91 %, none; 0.57 at 357 and 0.31 at 346; a round lens 8 % of the car high, 0.89 as high as wide. */
const LAMP_HIGH = 0.09, PIPE_WIDE = 0.11, VALANCE_ACROSS = 0.85, ROOF_SAT = 0.53, DUSK_SAT = 0.25, LIT_TALL = 0.05, LIT_ROUND = 0.6
/** bf91001a, before (#255): by night the body away from its lamps shone a flat red, its brightest channel 0.37 on
 * average (linear), from the bodies' night fill 13 times the world's and the town's lamps summed on every face. With
 * only the fill put right it was 0.16, with only the lamps 0.33; after both 0.10 (the town's lamps on its top). */
// Calibrated GT7 measures 0.139 on the unbraked coupe; the overlit body measured 0.16 or higher.
const NIGHT_PAINT = 0.15

const K = COUPE_KINDS, LAMP = 15, PAINT = 12 | (16 << 8) | 128
/** Chromium's reflectance head-on (linear; Real-Time Rendering's table of metals): a badge brighter than that, or one
 * with much diffuse colour under its shine, reads as white chalk under the night's ambient light. */
const CHROMIUM = 0.561, CHALK_DIFFUSE = 0.05   // 0.556 and a byte of the colour map's rounding; the diffuse bound is provisional, until a night look

const BADGE_CHECKS = `
import sys, json
sys.path.insert(0, sys.argv[1])
import numpy as np, badge as B
rows = []
def check(ok, what): rows.append([bool(ok), what])
# A white emblem, the worst case: what the maps make of its face and of the chrome round its edge.
colour, mat, coat, share = B.maps(np.ones((256, 256)), np.ones((256, 256, 3)))
for name, (x, y) in (('face', (B.ICON_PX // 2, B.ICON_PX // 2)), ('edge', ((B.CHROME_PATCH[0] + B.CHROME_PATCH[2]) // 2, (B.CHROME_PATCH[1] + B.CHROME_PATCH[3]) // 2))):
    base = float(B.lin(colour[y, x] / 255.0).max()); metallic = float(mat[y, x, 2]) / 255
    check(base <= float(sys.argv[2]) and base * (1 - metallic) <= float(sys.argv[3]),
          f'a white emblem\\'s {name} is dark chrome: base {base:.3f} (at most {sys.argv[2]}), diffuse {base * (1 - metallic):.3f} (at most {sys.argv[3]})')
# A gold emblem keeps its hue under the cap.
gold = np.array([0.9, 0.6, 0.25])
colour = B.maps(np.ones((256, 256)), np.ones((256, 256, 3)) * gold)[0]
got = B.lin(colour[B.ICON_PX // 2, B.ICON_PX // 2] / 255.0)
check(np.abs(got / got.max() - gold / gold.max()).max() < 0.02, f'a gold emblem stays gold: {np.round(got, 2).tolist()} from {gold.tolist()}')
# Placement: a car's own anchors, under an explicit --place.
o = B.placement('toro_furia_60', {})
check(o.get('rear') is False and o.get('front', {}).get('height_mm', 0) >= 470, f'toro_furia_60: a nose crest at least 470 mm up and no rear shield: {o}')
o = B.placement('toro_furia_60', {'rear': {'y_mm': 640}, 'front': False})
check(o == {'rear': {'y_mm': 640}, 'front': False}, f'an explicit --place wins at each end: {o}')
check(B.placement(None, {}) == {} and B.placement('some_other_car', {}) == {}, 'a car with no anchors keeps the search')
# A low nose: a 330 mm bumper face, then a hood sloping back at 60 degrees from facing forward.
P = np.array([[x, y, z] for x, y in ((2250, 0), (2250, 330), (1800, 590), (-2250, 590)) for z in (-900, 900)], float)
idx = np.array([t for k in range(3) for t in ((2 * k, 2 * k + 3, 2 * k + 1), (2 * k, 2 * k + 2, 2 * k + 3))])
S = B.Surface(P, idx, np.zeros((len(P), 2)), np.zeros((4, 4, 4), np.uint8))
st, why = B.place(S, 1.0, 'front', 1800.0, 590.0, B.placement('toro_furia_60', {})['front'])
y = None if st is None else float(st['centre_mm'][1])
check(y is not None and abs(y - 485) <= 20, f'the anchor lifts the nose badge onto the sloped hood: centre {y} mm ({why or st["anchor"]})')
st, why = B.place(S, -1.0, 'front', 1800.0, 590.0, {'height_mm': 3000, 'pitch_deg': 60, 'size_mm': 100})
check(st is not None and 'no spot at 3000' in st['anchor'], f'an anchor with no mount falls back to the search and says so: {why or st["anchor"]}')
print(json.dumps(rows))
`

function factoryChecks(check) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const workflow = JSON.parse(readFileSync(join(root, 'factory/workflows/car-local.json'), 'utf8'))
  check(workflow.nodes.find((n) => n.id === 'assemble').args.includes('--rear-hardware'), 'car-local builds the rear hardware: its assemble step passes --rear-hardware')
  const python = process.env.VW_ASSEMBLE_PYTHON ?? join(homedir(), '.village/engine/assemble/venv/bin/python')
  if (!existsSync(python)) return check(false, `the badge checks did NOT RUN: no assembler Python at ${python}`)
  const run = spawnSync(python, ['-I', '-B', '-c', BADGE_CHECKS, join(root, 'sf/assemble'), String(CHROMIUM), String(CHALK_DIFFUSE)], { encoding: 'utf8', timeout: 60_000 })
  if (run.status !== 0) return check(false, `the badge checks did not run: ${run.stderr.trim().split('\n').at(-1) ?? run.error?.message}`)
  for (const [ok, what] of JSON.parse(run.stdout)) check(ok, what)
}

if (process.argv.includes('--cpu')) {
  let failed = 0
  factoryChecks((ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ })
  console.log(failed ? `car-rear --cpu: ${failed} FAILED` : 'car-rear --cpu: ok (the page checks did not run)')
  process.exit(failed ? 1 : 0)
}

const out = arg('out', '') && resolve(arg('out', ''))
if (out) mkdirSync(out, { recursive: true })
const kit = await start()
const { check } = kit
factoryChecks(check)

// ── The cells ──
{
  const o = { ...GT_COUPE, paint: PAINT }, core = sculptCoupe(o), script = sculptCoupeScript(o)
  let differ = 0
  for (let i = 0; i < core.cells.length; i++) if (core.cells[i] !== script.cells[i]) differ++
  check(differ === 0, `the core's coupe is the script's, cell for cell (${differ} differ)`)
  const { cells } = script, [w, h, d] = script.size, S = GT_COUPE.per * 10, zc = d / 2
  // The first cell seen from straight behind, in each row and column.
  const behind = (y, z) => { for (let x = 0; x < w; x++) { const k = cells[x + w * (z + d * y)]; if (k) return k } return 0 }
  const red = (k) => (k & 15) === LAMP && ((k >> 8) & 255) >= 16 && ((k >> 8) & 255) < 26
  for (const side of [-1, 1]) {
    let lo = h, hi = -1, eye = 0
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) {
      if (Math.sign(z + 0.5 - zc) !== side) continue
      const k = behind(y, z)
      if (red(k) && y / S < 0.8) { lo = Math.min(lo, y); hi = Math.max(hi, y) }
      if (k === K.tail && y / S < 0.8) eye++
    }
    const high = (hi - lo + 1) / S
    check(high >= LAMP_HIGH && eye >= 6, `the ${side < 0 ? 'left' : 'right'} tail lamp is ${high.toFixed(3)} m high from behind (at least ${LAMP_HIGH}), with an eye of ${eye} cells`)
  }
  const coarse = coarser(cells, script.size, 4), [cw, ch, cd] = coarse.size
  let coarseLamps = 0
  for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < 3; x++) if (red(coarse.kinds[x + cw * (z + cd * y)])) coarseLamps++
  check(coarseLamps >= 2, `made four times coarser it keeps ${coarseLamps} cells of tail lamp`)
  let badge = 0
  const pipe = [[d, -1], [d, -1]]
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) {
    const u = Math.abs(z + 0.5 - zc) / S, Y = (y + 0.5) / S, k = behind(y, z)
    if (k === K.chrome && u < 0.1 && Y > 0.55 && Y < 0.8) badge++
    if (k === K.chrome && Y < 0.32 && u > 0.3) { const p = pipe[z < zc ? 0 : 1]; p[0] = Math.min(p[0], z); p[1] = Math.max(p[1], z) }
  }
  check(badge >= 6, `a chrome badge between the lamps: ${badge} cells`)
  const bore = pipe.map(([a, b]) => (b - a + 1) / S)
  check(Math.min(...bore) >= PIPE_WIDE, `two pipes, ${bore.map((v) => v.toFixed(3)).join(' and ')} m across (at least ${PIPE_WIDE})`)
  // The valance: under the bumper, how much of the tail's width is dark across the rows from 22 to 28 cm.
  let dark = 0, all = 0
  for (const Y of [0.225, 0.25, 0.275]) {
    const y = Math.floor(Y * S)
    for (let z = 0; z < d; z++) { const k = behind(y, z); if (!k) continue; all++; if (k === K.carbon || k === K.liner || k === K.gloss || k === K.chrome) dark++ }
  }
  check(dark / all >= VALANCE_ACROSS, `a black valance across ${(100 * dark / all).toFixed(0)} % of the tail under the bumper (at least ${100 * VALANCE_ACROSS} %)`)
  // From behind and 22 degrees above, at a cell a pixel: paint beside the rear glass.
  const up = Math.tan(22 * Math.PI / 180), view = new Map()
  for (let z = 0; z < d; z++) for (let row = -w; row < h * 2; row++) {
    // A ray down the car from behind: each cell forward, it falls `up` cells; `row` is where it starts at x = 0.
    for (let x = 0; x < w; x++) {
      const y = Math.floor(row - x * up)
      if (y < 0) break
      if (y >= h) continue
      const k = cells[x + w * (z + d * y)]
      if (k) { view.set(`${z},${row}`, k); break }
    }
  }
  // The rear window: the glass seen down the car's middle, and all the glass that touches it in the view (not the
  // side windows, which the C-pillars part from it).
  const four = [[1, 0], [-1, 0], [0, 1], [0, -1]], mid = Math.floor(zc), rear = new Set()
  const first = [...view].filter(([at, k]) => k === K.glass && Number(at.split(',')[0]) === mid).map(([at]) => at)
  for (const stack = first.slice(0, 1); stack.length;) {
    const at = stack.pop()
    if (rear.has(at)) continue
    rear.add(at)
    const [z, row] = at.split(',').map(Number)
    for (const [a, b] of four) { const next = `${z + a},${row + b}`; if (view.get(next) === K.glass && !rear.has(next)) stack.push(next) }
  }
  let teeth = 0
  for (const [at, k] of view) {
    if (k !== PAINT) continue
    const [z, row] = at.split(',').map(Number)
    if (four.some(([a, b]) => rear.has(`${z + a},${row + b}`))) teeth++
  }
  check(rear.size > 500, `the rear window is ${rear.size} cells in the view from behind and above`)
  check(teeth === 0, `no paint touches the rear glass from behind and above (${teeth} cells do)`)
}

// ── The page ──
try {
  const page = await kit.city('people=0&fire=0&sound=0&music=0&living=finecar&hour=12&scale=1&seat=1&traffic=0', { size: [1280, 720], dpr: 2 })
  await page.waitForFunction(() => { const e = globalThis.engine; const t = e?.alive?.things?.[0]; return !!t && e.alive.where(t) && e.bodies === 0 && e.alive.look(t).parts.some((p) => p.cell > 0) && e.smoothing?.() === 0 }, null, { timeout: 90_000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #where, #realm, #first, #drive-hud { display: none !important }' }).catch(() => {})
  await page.evaluate(() => { const e = globalThis.engine; e.first?.engage(); e.alive.mount(e.alive.things[0]) })
  await page.waitForFunction(() => globalThis.engine.alive.riding, null, { timeout: 10_000 })
  await page.waitForTimeout(2500)
  await still(page, { sun: true }).catch(() => {})
  await page.waitForTimeout(1500)
  // Read the world canvas immediately after submission, before the swap chain clears it.
  const shot = async (name) => {
    await page.waitForTimeout(700)
    const png = await page.evaluate(() => new Promise((resolve) => {
      const off = globalThis.engine.watch(() => {
        off()
        queueMicrotask(() => resolve(document.querySelector('body > canvas').toDataURL().split(',')[1]))
      })
    }))
    if (out) writeFileSync(`${out}/${name}.png`, Buffer.from(png, 'base64'))
    return png
  }
  const day = await shot('day')
  await page.evaluate(() => globalThis.engine.off.add('pieces'))
  const bare = await shot('day-bare')
  await page.evaluate(() => globalThis.engine.off.delete('pieces'))
  // At five, with the sky's blue low and bright, is when the coat turned the roof lilac.
  await page.evaluate(() => { globalThis.engine.hour = 17 })
  await page.waitForTimeout(2500)
  const dusk = await shot('dusk')
  await page.evaluate(() => { globalThis.engine.hour = 22 })
  await page.waitForTimeout(2500)
  await still(page, { sun: true }).catch(() => {})
  const night = await shot('night')
  await page.keyboard.down('Space')
  await page.waitForTimeout(600)
  const brake = await shot('night-brake')
  await page.keyboard.up('Space')
  const m = await page.evaluate(async ([day, bare, night, brake, dusk]) => {
    const read = async (png) => { const b = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), c = new OffscreenCanvas(b.width, b.height).getContext('2d'); c.drawImage(b, 0, 0); return c.getImageData(0, 0, b.width, b.height) }
    const [a, z, n, s, e] = await Promise.all([day, bare, night, brake, dusk].map(read)), w = a.width, h = a.height, d = a.data
    const L = (data, i) => (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) / 255
    // The mounted coupe sits below the horizon. Exclude distant red objects that also vanish with pieces off.
    const xs = [], ys = []
    for (let y = Math.floor(h * 0.5); y < h * 0.95; y++) for (let x = Math.floor(w * 0.3); x < w * 0.7; x++) {
      const i = (y * w + x) * 4
      if (Math.abs(L(d, i) - L(z.data, i)) > 0.04 && d[i] > 1.5 * d[i + 1] && d[i] > 90) { xs.push(x); ys.push(y) }
    }
    xs.sort((p, q) => p - q); ys.sort((p, q) => p - q)
    const at = (v, f) => v[Math.min(v.length - 1, Math.floor(v.length * f))] ?? 0
    const x0 = at(xs, 0.005), x1 = at(xs, 0.995), y0 = at(ys, 0.002), y1 = at(ys, 0.998), W = x1 - x0, H = y1 - y0
    // The roof: the top tenth of the car, its middle half across; the mean of what is of the car there (its colour
    // changes when the pieces are off: by brightness, a red roof is near the road's) and redder than grey, as HSL.
    const car = (i) => Math.abs(d[i] - z.data[i]) + Math.abs(d[i + 1] - z.data[i + 1]) + Math.abs(d[i + 2] - z.data[i + 2]) > 60
    const roof = (p) => {
      let r = 0, g = 0, b = 0, count = 0
      for (let y = y0; y < y0 + 0.1 * H; y++) for (let x = Math.round(x0 + 0.25 * W); x < x0 + 0.75 * W; x++) {
        const i = (y * w + x) * 4
        if (p[i] > 1.15 * p[i + 1] && p[i] > 50 && car(i)) { r += p[i]; g += p[i + 1]; b += p[i + 2]; count++ }
      }
      r /= count * 255; g /= count * 255; b /= count * 255
      const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, sat = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1))
      let hue = max === r ? 60 * (((g - b) / (max - min)) % 6) : max === g ? 60 * ((b - r) / (max - min) + 2) : 60 * ((r - g) / (max - min) + 4)
      if (hue < 0) hue += 360
      return { sat, hue, rgb: [r, g, b].map((v) => Math.round(v * 255)), count }
    }
    // A lamp glowing: a red pixel at the top of the scale, which paint lit by night (to about 210) never is; in each half
    // of the car's lower two thirds.
    const lit = (data, i) => data[i] >= 250 && data[i] > 2 * data[i + 1] && data[i] > 2 * data[i + 2]
    // The paint by night away from its lamps: what is of the car by day, outside a box round each side's lit lamp
    // grown by an eighth of the car's width (the lamp's own spill on the paint beside it is wanted); the mean of each
    // pixel's brightest channel, linear. A car by night is lit by the street, not by itself.
    const linear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
    const paint = (data) => {
      const box = [[x1, y1, x0, y0], [x1, y1, x0, y0]], grow = W / 8
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (lit(data, (y * w + x) * 4)) { const b = box[x < x0 + W / 2 ? 0 : 1]; b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y) }
      const near = (x, y) => box.some((b) => b[2] >= b[0] && x >= b[0] - grow && x <= b[2] + grow && y >= b[1] - grow && y <= b[3] + grow)
      let sum = 0, count = 0
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4
        if (!car(i) || near(x, y)) continue
        sum += Math.max(linear(data[i]), linear(data[i + 1]), linear(data[i + 2])); count++
      }
      return { mean: sum / Math.max(count, 1), count }
    }
    const area = (data) => { const half = [0, 0]; for (let y = Math.round(y0 + 0.3 * H); y < y1; y++) for (let x = x0; x < x1; x++) if (lit(data, (y * w + x) * 4)) half[x < x0 + W / 2 ? 0 : 1]++; return half.map((v) => (100 * v) / (W * H)) }
    // The lit lamp's shape each side: how many rows have three lit pixels or more (of the car's height), and that over
    // the widest lit row. A round lens is about as tall as it is wide; a strip is far wider.
    const shape = (data) => [0, 1].map((side) => {
      let rows = 0, wide = 0
      for (let y = Math.round(y0 + 0.3 * H); y < y1; y++) {
        let n = 0, lo = x1, hi = -1
        for (let x = side ? Math.round(x0 + W / 2) : x0; x < (side ? x1 : x0 + W / 2); x++) if (lit(data, (y * w + x) * 4)) { n++; lo = Math.min(lo, x); hi = Math.max(hi, x) }
        if (n >= 3) rows++
        if (n) wide = Math.max(wide, hi - lo + 1)
      }
      return { tall: rows / H, round: rows / Math.max(wide, 1) }
    })
    return { car: [x0, y0, W, H], roof: roof(d), dusk: roof(e.data), night: area(n.data), lamps: shape(n.data), brake: area(s.data), paint: paint(n.data), braked: paint(s.data) }
  }, [day, bare, night, brake, dusk])
  console.log(`  the car at ${m.car.join(', ')} (x, y, width, height in pixels); its roof ${m.roof.rgb.join(', ')} over ${m.roof.count} pixels`)
  kit.check(m.car[2] > 200 && m.car[3] > 150 && m.roof.count > 500, 'the car is found in the chase camera\'s picture')
  const red = (hue) => hue > 335 || hue < 15
  kit.check(m.roof.sat >= ROOF_SAT && red(m.roof.hue), `at noon its roof keeps its red: saturation ${m.roof.sat.toFixed(2)} (at least ${ROOF_SAT}), hue ${m.roof.hue.toFixed(0)} degrees (335 to 15)`)
  kit.check(m.dusk.sat >= DUSK_SAT && red(m.dusk.hue), `at five too, not lilac: ${m.dusk.rgb.join(', ')}, saturation ${m.dusk.sat.toFixed(2)} (at least ${DUSK_SAT}), hue ${m.dusk.hue.toFixed(0)} degrees (335 to 15)`)
  kit.check(m.lamps.every((l) => l.tall >= LIT_TALL && l.round >= LIT_ROUND), `at night each tail lamp glows as a round lens: ${m.lamps.map((l) => `${(100 * l.tall).toFixed(1)} % of the car high, ${l.round.toFixed(2)} as high as wide`).join('; ')} (at least ${100 * LIT_TALL} % and ${LIT_ROUND})`)
  kit.check(m.paint.count > 5000 && m.braked.count > 5000 && Math.max(m.paint.mean, m.braked.mean) <= NIGHT_PAINT, `at night the paint away from the lamps is dark: its brightest channel ${m.paint.mean.toFixed(3)} on average, ${m.braked.mean.toFixed(3)} braking (linear, at most ${NIGHT_PAINT}; over ${m.paint.count} and ${m.braked.count} pixels)`)
  kit.check([0, 1].every((i) => m.brake[i] >= 2 * m.night[i]), `held on the brakes they glow brighter, over ${m.brake.map((v) => v.toFixed(2)).join(' % and ')} % of the car against ${m.night.map((v) => v.toFixed(2)).join(' % and ')} % (at least twice as much)`)
} catch (e) { kit.check(false, `the page: ${e.message}`) }
await kit.finish('car-rear')
