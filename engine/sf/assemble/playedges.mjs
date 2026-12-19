// The part edges as a player sees them (#2004): fixed frames of one car in a local SF build, then two numbers read off them.
//   node sf/assemble/playedges.mjs --dist <fast build> --out <dir> --regions <pack.bin with distance maps> --hue r,g,b
//        --pack before=<pack.bin> --pack after=<pack.bin> [--car hoshi_wrt] [--measure-only]
// `--hue` is partmaps.json's `pigment`, the source picture's paint colour. `--regions` says where the lamps and the rear pane
// are: its own lamp and glass outlines, projected with the frame's camera, so every variant is read in the same places.
//   lamp: pixels of the source paint's hue within 8 px outside a lamp (a lens's own bluish reflections are inside it).
//     Over LAMP_PX a person sees a coloured line.
//   pane: the share of the rear pane brighter than PANE_LUMA. Over PANE_SHARE a person sees paint or a patch on the glass.
// Bounds are for the chase camera at 3384 px wide, about 3.5 mm a pixel: a 1 px line 40 px long is 14 cm of a lamp's
// outline, and a tenth of a rear window is a patch the size of a hand. A sun glint is far smaller than that.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { plain } from '../../player/serve.mjs'
import { CHROME, launchChrome, turn } from '../../test/kit.mjs'
import { readPng, writePng } from '../detail.mjs'
import { decodeHuskPack } from '../husk-pack.mjs'
import { huskModelMatrix } from '../../page/husk-car.ts'

export const LAMP_PX = 40, PANE_SHARE = 0.1, PANE_LUMA = 110, RING = 8
// Source-paint pixel thresholds (#2004): matches paintgate/partmaps pigment brightness (hi > 90) and chroma (ch > 45),
// plus a minimum HSV saturation (ch / hi >= 0.42) so genuine dark cool shadows (hi <= 90) and pale sky-tinted neutral
// reflections on bezels/chrome (sat < 0.42) never false-positive while saturated paint bleed around lamps or into glass does.
export const SOURCE_CHROMA = 45, SOURCE_VAL = 90, SOURCE_SAT = 0.42, SOURCE_HUE_TOL = 0.3

/** Whether an sRGB pixel carries saturated source paint (not a dark shadow or pale sky reflection). */
export function isSourcePaint(r, g, b, hue) {
  const lo = Math.min(r, g, b), hi = Math.max(r, g, b), ch = hi - lo
  return hi > SOURCE_VAL && ch > SOURCE_CHROMA && ch / hi >= SOURCE_SAT && [r, g, b].every((c, k) => Math.abs((c - lo) / ch - hue[k]) < SOURCE_HUE_TOL)
}

const sub = (a, b) => a.map((v, i) => v - b[i]), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** The car's shell, the lamp and glass map of the regions pack, and per triangle its side and whether it looks backward. */
function regionsOf(bytes) {
  const pack = decodeHuskPack(bytes), p = pack.parts.find((q) => q.name === 'outside')
  assert.equal(p?.edges, 'distance', 'the regions pack must carry distance maps')
  const mask = readPng(p.maskBytes), right = new Uint8Array(p.index.length / 3), back = new Uint8Array(right.length)
  for (let t = 0; t < right.length; t++) {
    const v = [0, 1, 2].map((k) => p.index[t * 3 + k] * 9), mid = (j) => (p.vertex[v[0] + j] + p.vertex[v[1] + j] + p.vertex[v[2] + j]) / 3
    right[t] = mid(2) < 0 ? 0 : 1; back[t] = mid(3) < -0.3 && mid(0) < 0 ? 1 : 0
  }
  return { p, mask, right, back }
}

/** 0 none, 1-4 head left/right and tail left/right, 5 the rear pane: the mask's own texel under a point of triangle `t`. */
function regionAt({ mask: { width, height, data }, right, back }, t, u, v) {
  const x = Math.min(width - 1, Math.max(0, Math.floor(u * width))), y = Math.min(height - 1, Math.max(0, Math.floor(v * height))), i = (y * width + x) * 4
  return data[i + 1] > 127 ? 1 + right[t] : data[i + 2] > 127 ? 3 + right[t] : data[i] > 127 && back[t] ? 5 : 0
}

/** The region of each screen pixel: the car's nearest triangle there, so a spoiler hides the pane behind it. */
function paintRegions(regions, meta) {
  const { p } = regions
  const [w, h] = meta.canvas, { eye, forward, right, up, tanHalf } = meta.view
  const m = huskModelMatrix(new Float64Array(16), meta.pose)          // the renderer's own placing of the pack in the world
  const n = p.vertex.length / 9, screen = new Float64Array(n * 3)
  for (let i = 0; i < n; i++) {
    const at = [0, 1, 2].map((k) => m[k] * p.vertex[i * 9] + m[4 + k] * p.vertex[i * 9 + 1] + m[8 + k] * p.vertex[i * 9 + 2] + m[12 + k])
    const X = sub(at, eye), z = dot(X, forward)
    screen.set([w / 2 + dot(X, right) / z / tanHalf * h / 2, h / 2 - dot(X, up) / z / tanHalf * h / 2, z], i * 3)
  }
  const map = new Uint8Array(w * h), depth = new Float32Array(w * h).fill(Infinity)
  for (let t = 0; t < p.index.length / 3; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => p.index[t * 3 + k] * 3)
    const ax = screen[a], ay = screen[a + 1], bx = screen[b], by = screen[b + 1], cx = screen[c], cy = screen[c + 1]
    const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if (!area || screen[a + 2] <= 0 || screen[b + 2] <= 0 || screen[c + 2] <= 0) continue
    for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)); y <= Math.min(h - 1, Math.floor(Math.max(ay, by, cy) - 0.5)); y++) {
      for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)); x <= Math.min(w - 1, Math.floor(Math.max(ax, bx, cx) - 0.5)); x++) {
        const s = ((x + 0.5 - ax) * (cy - ay) - (cx - ax) * (y + 0.5 - ay)) / area, v = ((bx - ax) * (y + 0.5 - ay) - (x + 0.5 - ax) * (by - ay)) / area
        if (s < 0 || v < 0 || s + v > 1) continue
        const z = 1 / ((1 - s - v) / screen[a + 2] + s / screen[b + 2] + v / screen[c + 2])
        if (z >= depth[y * w + x]) continue
        const uv = [6, 7].map((j) => z * ((1 - s - v) * p.vertex[a * 3 + j] / screen[a + 2] + s * p.vertex[b * 3 + j] / screen[b + 2] + v * p.vertex[c * 3 + j] / screen[c + 2]))    // perspective-correct
        depth[y * w + x] = z; map[y * w + x] = regionAt(regions, t, uv[0], uv[1])
      }
    }
  }
  return map
}

/** One frame's numbers: source-coloured pixels round each lamp in sight, and the rear pane's bright share. */
export function measure(frame, map, hue, counted = null) {
  const { width: w, height: h, data } = frame
  const source = (i) => isSourcePaint(data[i * 4], data[i * 4 + 1], data[i * 4 + 2], hue)
  const out = {}
  for (const [id, name] of [[1, 'head left'], [2, 'head right'], [3, 'tail left'], [4, 'tail right']]) {
    const near = new Uint8Array(w * h)
    let lamp = 0
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (map[y * w + x] !== id) continue
      lamp++
      for (let dy = -RING; dy <= RING; dy++) for (let dx = -RING; dx <= RING; dx++) {
        if (dx * dx + dy * dy <= RING * RING && x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h) near[(y + dy) * w + x + dx] = 1
      }
    }
    if (lamp < 200) continue                                     // under 200 px of lamp it is turned away from this camera
    let n = 0
    for (let i = 0; i < near.length; i++) if (near[i] && !map[i] && source(i)) { n++; counted?.push(i) }
    out[name] = n
  }
  let pane = 0, bright = 0
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x
    if (map[i] !== 5 || [i - 2, i + 2, i - 2 * w, i + 2 * w].some((j) => map[j] !== 5)) continue    // the pane's own edge is not its face
    pane++
    if (0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2] > PANE_LUMA || source(i)) bright++
  }
  if (pane > 2000) out['rear pane'] = Math.round((bright / pane) * 1000) / 1000
  return out
}

export function expectedRegionsOf(frameName = '') {
  if (frameName.startsWith('day-front')) return ['head left', 'head right']
  if (frameName.startsWith('day-chase') || frameName.startsWith('night-brake')) return ['tail left', 'tail right', 'rear pane']
  return []
}

export function faultsOf(got, frameName = '') {
  const faults = Object.entries(got).filter(([name, v]) => v > (name === 'rear pane' ? PANE_SHARE : LAMP_PX))
  const required = expectedRegionsOf(frameName)
  if (required.length) {
    for (const k of required) if (!(k in got)) faults.push([k, 'missing'])
  } else if (Object.keys(got).length === 0) {
    faults.push(['regions', 'missing'])
  }
  return faults
}

async function shoot({ dist, out, car, packs }) {
  const site = await plain(dist, '127.0.0.1', 0), back = await turn(), log = {}
  // Without this the page sees an automated browser and draws no frame to read.
  const browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    for (const [variant, file] of packs) {
      const context = await browser.newContext({ viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1, bypassCSP: true, serviceWorkers: 'block' })
      let served = 0
      await context.route(`**/husk/${car}.bin*`, (r) => { served++; return r.fulfill({ body: readFileSync(file), contentType: 'application/octet-stream' }) })
      await context.addInitScript(() => { try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })) } catch {} })
      const page = await context.newPage(); page.setDefaultTimeout(120_000)
      page.on('pageerror', (e) => console.log('  page error', e.message.slice(0, 300)))
      await page.goto(`${site.url}/sf/index.html?hour=13&intro=0&sound=0&seat=1&weather=clear&scale=1`)
      await page.waitForFunction(() => globalThis.engine?.huskResidency && globalThis.engine?.carSummon && globalThis.engine?.explore?.state === 'in')
      const summoned = await page.evaluate(async (id) => {
        const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms)); e.hour = 13
        if (e.me.on) e.me.walk(false)
        Object.assign(e.pose, { x: 50050, z: 67860, y: e.ground(50050, 67860) + 3, yaw: 1.73, pitch: -0.1 }); await sleep(800)
        let thing = null; for (let i = 0; i < 5 && !thing; i++) { thing = await e.carSummon.summon({ model: id, color: 'Red' }); if (!thing) await sleep(700) }
        if (!thing) return false
        const t = performance.now(); while (performance.now() - t < 45_000 && !(e.huskLoad.models[id]?.readyAt && e.huskStreet?.()?.models?.[id]?.levelsReady?.[0])) await sleep(150)
        globalThis.__car = thing; e.alive.mount(thing); await sleep(2500); return true
      }, car)
      assert.ok(summoned && served, `${variant}: ${car} was not delivered from the given pack`)
      await page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 }, null, { timeout: 25_000 }).catch(() => console.log('  world not settled'))
      await sleep(1200)
      const shot = async (name) => {
        const got = await page.evaluate(() => new Promise((done) => { const e = globalThis.engine, stop = e.watch(() => { stop(); requestAnimationFrame(() => {
          const c = document.querySelector('canvas'), t = globalThis.__car, v = e.view(), w = e.alive.where(t)
          const near = (q) => Math.hypot(q.pos[0] + q.size[0] / 2 - w.at[0], q.pos[2] + q.size[2] / 2 - w.at[2])
          const poses = []; e.alive.huskCars(t.husk?.id ?? t.modelId, poses)
          const q = poses.sort((a, b) => near(a) - near(b))[0]
          const meta = { scale: e.scale, canvas: [c.width, c.height], pose: q && { pos: [...q.pos], rot: [...q.rot], off: [...q.off], size: [...q.size] }, view: { eye: [...v.eye], forward: [...v.forward], right: [...v.right], up: [...v.up], tanHalf: v.tanHalf } }
          c.toBlob((b) => { const r = new FileReader(); r.onload = () => done({ meta, png: r.result.split(',')[1] }); r.readAsDataURL(b) }, 'image/png') }) }) }))
        console.log(`  shot ${name}-${variant}`)
        writeFileSync(join(out, `${name}-${variant}.png`), Buffer.from(got.png, 'base64')); log[`${name}-${variant}`] = got.meta
      }
      const key = (k, on) => page.evaluate(([k, on]) => globalThis.engine.input.hold(k, on), [k, on])
      console.log(`  ${variant}: ${car} in play`)
      await shot('day-chase')
      await key('KeyX', true); await sleep(1200); await shot('day-front'); await key('KeyX', false); await sleep(800)
      await page.evaluate(() => { globalThis.engine.hour = 21.5 }); await sleep(2500)
      await key('Space', true); await sleep(700); await shot('night-brake'); await key('Space', false)
      await context.close()
    }
  } finally { await browser.close().catch(() => {}); back(); site.close?.() }
  writeFileSync(join(out, 'frames.json'), JSON.stringify(log, null, 1))
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const { values: args } = parseArgs({ options: {
    dist: { type: 'string' }, out: { type: 'string' }, regions: { type: 'string' }, hue: { type: 'string' },
    car: { type: 'string', default: 'hoshi_wrt' }, pack: { type: 'string', multiple: true }, 'measure-only': { type: 'boolean' },
  } })
  if (!args.out || !args.regions || !args.hue || !args.pack?.length || (!args.dist && !args['measure-only'])) throw new Error('Supply --dist, --out, --regions, --hue and one or more --pack name=<pack.bin>')
  const out = resolve(args.out), packs = args.pack.map((a) => [a.slice(0, a.indexOf('=')), resolve(a.slice(a.indexOf('=') + 1))])
  mkdirSync(out, { recursive: true })
  if (!args['measure-only']) await shoot({ dist: resolve(args.dist), out, car: args.car, packs })
  const regions = regionsOf(readFileSync(args.regions)), hue = args.hue.split(',').map(Number), frames = JSON.parse(readFileSync(join(out, 'frames.json'))), report = {}
  for (const [name, meta] of Object.entries(frames)) {
    assert.equal(meta.scale, 1, `${name}: drawn at render scale ${meta.scale}, two frames are only comparable at 1`)
    const frame = readPng(readFileSync(join(out, `${name}.png`))), map = paintRegions(regions, meta), counted = [], got = measure(frame, map, hue, counted), faults = faultsOf(got, name)
    // Where it read: lamps green, the rear pane yellow, each counted pixel cyan. A number is only as good as this picture.
    for (let i = 0; i < map.length; i++) if (map[i]) frame.data.set(map[i] === 5 ? [255, 255, 0] : [0, 255, 0], i * 4)
    for (const i of counted) frame.data.set([0, 255, 255], i * 4)
    writeFileSync(join(out, `${name}.regions.png`), writePng(frame.width, frame.height, frame.data, 1))
    report[name] = { ...got, PASS: !faults.length }
    console.log(`${name.padEnd(22)} ${faults.length ? 'FAIL' : 'PASS'} ${JSON.stringify(got)}`)
  }
  writeFileSync(join(out, 'edges.json'), JSON.stringify(report, null, 1))
  const last = packs.at(-1)[0]
  process.exitCode = Object.entries(report).some(([name, r]) => name.endsWith(`-${last}`) && !r.PASS) ? 1 : 0
  process.exit(process.exitCode)                                  // the game's server and browser leave handles open
}
