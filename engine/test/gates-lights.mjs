// The lamp output gates (#584): sf/gates/night-lamps.mjs (m21), night-spill.mjs (M9), trim-specks.mjs (m2) and their shared reader
// sf/gates/lamp-frames.mjs, on small synthetic frames. No GPU. The fixtures are 1280 x 720 night frames with the lamps
// where the gates look (the on-axis views' lamp rows), built by `frame`; what a real capture of each current car reads
// is in the vehicle-pipeline skill's gate list.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPng, writePng } from '../sf/detail.mjs'
import { GATES } from '../sf/gates/index.mjs'
import { blobsIn, boxOf, meanIn, readShot } from '../sf/gates/lamp-frames.mjs'
import { gate as nightLamps, MIN_BLOOM_RATIO } from '../sf/gates/night-lamps.mjs'
import { gate as nightSpill, MIN_HEAD_SPILL, MIN_LENS_CORE, MIN_STROBE_GLOW, MIN_TAIL_SPILL, lampExtent, roadBands, strobeColours } from '../sf/gates/night-spill.mjs'
import { lightsSpec } from '../sf/gates/night-shots.mjs'
import { gate as trimSpecks, MAX_SPECKS_PER_K, trimSpecks as readSpecks } from '../sf/gates/trim-specks.mjs'

const W = 1280, H = 720
let passed = 0
const test = async (name, fn) => { await fn(); passed++; console.log(`ok - ${name}`) }

/** An RGBA night frame: dark road `base`, then `paint(set, x, y)` per pixel. */
function frame(paint, base = [18, 18, 20]) {
  const data = new Uint8Array(W * H * 4)
  for (let i = 0; i < W * H; i++) { data[i * 4] = base[0]; data[i * 4 + 1] = base[1]; data[i * 4 + 2] = base[2]; data[i * 4 + 3] = 255 }
  const set = (x, y, rgb) => { if (x < 0 || y < 0 || x >= W || y >= H) return; const i = (y * W + x) * 4; data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2] }
  paint(set)
  return { width: W, height: H, data }
}
const rect = (set, x0, y0, x1, y1, rgb) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) set(x, y, rgb) }
const disc = (set, cx, cy, r, rgb) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) set(x, y, rgb) }

const dirs = []
function capture(files, manifestShots) {
  const dir = mkdtempSync(join(tmpdir(), 'gates-lights-'))
  dirs.push(dir)
  if (manifestShots) writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ shots: manifestShots }))
  for (const [name, img] of Object.entries(files)) writeFileSync(join(dir, `${name}.png`), writePng(img.width, img.height, img.data))
  return dir
}

const WHITE = [255, 255, 255], RED = [255, 40, 30]
/** Two lamps at the car's axis +- 100 px, radii `rl` and `rr`, at y 300; `pool` paints a road patch under them. */
const lamps = (colour, rl, rr, pool) => (set) => {
  if (pool) rect(set, 480, 400, 800, 520, pool)
  disc(set, W / 2 - 100, 300, rl, colour)
  disc(set, W / 2 + 100, 300, rr, colour)
}

await test('the reader and its pixels functions', () => {
  const img = frame((set) => { disc(set, 100, 100, 5, WHITE); disc(set, 200, 100, 3, WHITE) })
  const blobs = blobsIn(img, [0, 0, W, H], (d, i) => d[i] > 200, 1)
  assert.equal(blobs.length, 2)
  assert.equal(blobs[0].area, 81)
  assert.ok(Math.abs(blobs[0].cx - 100) < 0.01)
  assert.deepEqual(boxOf(img, [0, 0.5, 0.5, 2]), [0, 360, 640, 720])
  assert.equal(meanIn(img, [0, 0, 10, 10], (d, i) => d[i]), 18)
  assert.equal(meanIn(img, [0, 0, 10, 10], (d, i) => d[i], () => true), 0)
  assert.equal(readShot(null, 'x'), null)
})

await test('night-lamps: lamps that bloom alike pass, a half-sized one fails, with an overlay', async () => {
  const same = capture({ 'night-head-on': frame(lamps(WHITE, 8, 8)), 'night-tail-on': frame(lamps(RED, 8, 8)) })
  const ok = await nightLamps.run({ id: 'x', captureDir: same })
  assert.equal(ok.status, 'pass')
  assert.ok(ok.measure > 0.95, `ratio ${ok.measure}`)

  const odd = capture({ 'night-head-on': frame(lamps(WHITE, 8, 4)), 'night-tail-on': frame(lamps(RED, 8, 8)) })
  const bad = await nightLamps.run({ id: 'x', captureDir: odd })
  assert.equal(bad.status, 'fail')
  assert.ok(bad.measure < MIN_BLOOM_RATIO && bad.measure > 0.2, `ratio ${bad.measure}`)
  assert.ok(existsSync(bad.where), 'a failing frame leaves its overlay')
  assert.equal(readPng(readFileSync(bad.where)).width, W)
})

await test('night-lamps: one lamp missing or unlit fails, no frame is unmeasured, never a pass', async () => {
  const one = capture({ 'night-tail-on': frame((set) => disc(set, W / 2 - 100, 300, 8, RED)) })
  const r = await nightLamps.run({ id: 'x', captureDir: one })
  assert.equal(r.status, 'fail')
  assert.equal(r.measure, 0)
  const dark = capture({ 'night-head-on': frame(() => {}) })
  assert.equal((await nightLamps.run({ id: 'x', captureDir: dark })).status, 'fail')
  const none = capture({})
  const u = await nightLamps.run({ id: 'x', captureDir: none })
  assert.equal(u.status, 'unmeasured')
  assert.equal(u.measure, null)
  assert.equal((await nightLamps.run({ id: 'x', captureDir: null })).status, 'unmeasured')
})

await test('night-lamps: the off-axis frames are not read (their near lamp is larger by perspective)', async () => {
  const off = capture({ 'city-night-front': frame(lamps(WHITE, 8, 4)) })
  assert.equal((await nightLamps.run({ id: 'x', captureDir: off })).status, 'unmeasured')
})

await test('night-spill: tail lamps that leave red on the road pass, with or without the off frame; none fails', async () => {
  const pool = [70, 20, 18]
  const lit = frame(lamps(RED, 10, 10, pool)), dark = frame(lamps(RED, 10, 10))
  const pair = await nightSpill.run({ id: 'suv', captureDir: capture({ 'night-tail-on': lit, 'night-tail-off': frame(() => {}) }) })
  assert.equal(pair.status, 'pass')
  assert.ok(pair.measure >= MIN_TAIL_SPILL, `${pair.measure}`)
  assert.match(pair.note, /lamps-off frame/)
  const single = await nightSpill.run({ id: 'suv', captureDir: capture({ 'city-night-braking': lit }) })
  assert.equal(single.status, 'pass')
  assert.match(single.note, /road beside the car/)

  const same = await nightSpill.run({ id: 'suv', captureDir: capture({ 'night-tail-on': dark, 'night-tail-off': dark }) })
  assert.equal(same.status, 'fail', 'a drawn lamp that adds nothing to the road fails')
  assert.ok(same.measure < MIN_TAIL_SPILL)
  assert.ok(existsSync(same.where))
  const alone = await nightSpill.run({ id: 'suv', captureDir: capture({ 'night-tail-on': dark }) })
  assert.equal(alone.status, 'fail')
})

await test('night-spill: headlamps are judged by a lamps-off pair only', async () => {
  const lit = frame(lamps(WHITE, 10, 10, [90, 90, 90])), off = frame(lamps(WHITE, 10, 10))
  const ok = await nightSpill.run({ id: 'suv', captureDir: capture({ 'night-head-on': lit, 'night-head-off': frame(() => {}) }) })
  assert.equal(ok.status, 'pass')
  assert.ok(ok.measure >= MIN_HEAD_SPILL)
  const bad = await nightSpill.run({ id: 'suv', captureDir: capture({ 'night-head-on': off, 'night-head-off': off }) })
  assert.equal(bad.status, 'fail')
  const lone = await nightSpill.run({ id: 'suv', captureDir: capture({ 'night-head-on': lit }) })
  assert.equal(lone.status, 'unmeasured')
  assert.match(lone.note, /night-head-off/)
})

await test('night-spill: a strobe is judged only in frames pinned lit in the livery: glow passes, none fails, no pinned frame is unmeasured', async () => {
  assert.deepEqual(strobeColours('patrol').sort(), ['blue', 'red'])
  assert.deepEqual(strobeColours('suv'), [])
  // A lit lens (saturated, 40 x 6) inside its coloured halo, and a flat unlit one without.
  const glow = (colour) => frame((set) => {
    rect(set, 580, 205, 700, 245, colour === 'blue' ? [20, 40, 160] : [160, 30, 20])
    rect(set, 620, 220, 660, 226, colour === 'blue' ? [60, 100, 255] : [255, 60, 50])
  })
  const flat = (colour) => frame((set) => rect(set, 620, 220, 660, 226, colour === 'blue' ? [30, 60, 200] : [190, 30, 30]))
  const pin = (name, phase, mask, variant = 'patrol') => ({ name, strobe: { phase, mask }, variant })
  const both = [pin('night-strobe-red', 'red', 0b0011), pin('night-strobe-blue', 'blue', 0b1100)]
  // Each colour pinned lit in its own frame, both glowing: both are real readings, neither unmeasured.
  const ok = await nightSpill.run({ id: 'patrol', captureDir: capture({ 'night-strobe-red': glow('red'), 'night-strobe-blue': glow('blue') }, both) })
  assert.equal(ok.status, 'pass')
  assert.match(ok.note, /strobe blue: glow/)
  assert.match(ok.note, /strobe red: glow/)
  assert.doesNotMatch(ok.note, /unmeasured|not pinned|no frame/)
  // Pinned lit but dark in the frame: a failure, never "unmeasured" (the old gate called every dark frame unmeasured).
  const dark = await nightSpill.run({ id: 'patrol', captureDir: capture({ 'night-strobe-red': flat('red'), 'night-strobe-blue': glow('blue') }, both) })
  assert.equal(dark.status, 'fail')
  assert.match(dark.note, /strobe red: pinned lit but only/)
  // A saturated lens with no coloured light round it.
  const hard = await nightSpill.run({ id: 'patrol', captureDir: capture({ 'night-strobe-red': frame((set) => rect(set, 620, 220, 660, 226, [255, 10, 10])), 'night-strobe-blue': glow('blue') }, both) })
  assert.equal(hard.status, 'fail')
  assert.ok(hard.measure < MIN_STROBE_GLOW)
  // The same frames with no manifest (an old capture) or pinned dark say nothing about the strobes.
  const legacy = await nightSpill.run({ id: 'patrol', captureDir: capture({ 'patrol-night-front': glow('blue') }) })
  assert.equal(legacy.status, 'unmeasured')
  assert.match(legacy.note, /no run manifest/)
  const off = await nightSpill.run({ id: 'patrol', captureDir: capture({ 'night-strobe-red': flat('red'), 'night-strobe-blue': flat('blue') }, [pin('night-strobe-red', 'off', 0), pin('night-strobe-blue', 'off', 0)]) })
  assert.equal(off.status, 'unmeasured')
  assert.match(off.note, /strobe red: no frame with it pinned lit/)
  // Pinned lit in a paint with no livery is no strobe frame.
  const plain = await nightSpill.run({ id: 'patrol', captureDir: capture({ 'night-strobe-red': glow('red'), 'night-strobe-blue': glow('blue') }, both.map((m) => ({ ...m, variant: 'white' }))) })
  assert.equal(plain.status, 'unmeasured')
})

await test('night-spill: no frames at all is unmeasured, and a car with no hero entry has no lamp parts', async () => {
  const r = await nightSpill.run({ id: 'suv', captureDir: capture({}) })
  assert.equal(r.status, 'unmeasured')
  const u = await nightSpill.run({ id: 'no-such-car', captureDir: capture({}) })
  assert.equal(u.status, 'unmeasured')
})

// The patrol's podium front: its `grille` crop box is 440,380 420 x 180. Dark trim bars (luma 30) with a rim highlight.
const grille = (paint) => frame((set) => {
  rect(set, 0, 0, W, H, [200, 200, 205]) // white paint round it
  rect(set, 440, 380, 860, 560, [30, 30, 32])
  for (const y of [420, 450, 480]) rect(set, 460, y, 840, y + 10, [40, 40, 42]) // bars, a little brighter than the trim
  paint(set)
})

await test('trim-specks: a clean grille passes, a white tick fails with an overlay, a slat highlight is no speck', async () => {
  const clean = await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(() => {}) }) })
  assert.equal(clean.status, 'pass')
  assert.equal(clean.measure, 0)
  const tick = (set) => rect(set, 500, 424, 501, 429, [210, 210, 210]) // 1 x 5 px, like gt.json m2
  const bad = await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(tick) }) })
  assert.equal(bad.status, 'fail')
  assert.ok(bad.measure > MAX_SPECKS_PER_K)
  assert.ok(existsSync(bad.where))
  const edge = (set) => rect(set, 480, 440, 640, 441, [200, 200, 200]) // a long thin highlight along a slat
  assert.equal((await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(edge) }) })).status, 'pass')
  const tall = (set) => rect(set, 500, 424, 501, 432, [210, 210, 210]) // 8 px: a slat edge (the Richter's kidney), not a tick
  assert.equal((await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(tall) }) })).status, 'pass')
  const lit = (set) => { rect(set, 495, 420, 506, 436, [90, 90, 92]); rect(set, 500, 424, 501, 429, [210, 210, 210]) } // a tick on a lit patch: not on dark trim
  assert.equal((await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(lit) }) })).status, 'pass')
  const dim = (set) => rect(set, 500, 424, 501, 429, [48, 48, 50]) // 18 over the trim: below the margin
  assert.equal((await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(dim) }) })).status, 'pass')
})

await test('trim-specks: ticks that touch a highlight are part of it; the count is per 1000 trim pixels; the livery frame has its own box', async () => {
  const joined = (set) => { rect(set, 500, 424, 501, 429, [210, 210, 210]); rect(set, 502, 424, 506, 426, [120, 120, 120]) }
  assert.equal((await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'podium-white-front': grille(joined) }) })).status, 'pass')
  const two = readSpecks(grille((set) => { rect(set, 500, 424, 501, 429, [210, 210, 210]); rect(set, 600, 454, 601, 459, [210, 210, 210]) }), [440, 380, 860, 560])
  assert.equal(two.specks.length, 2)
  assert.ok(Math.abs(two.perK - (2 / two.trim) * 1000) < 1e-9)
  const livery = await trimSpecks.run({ id: 'patrol', captureDir: capture({ 'patrol-livery-front': grille((set) => rect(set, 500, 424, 501, 429, [210, 210, 210])) }) })
  assert.equal(livery.status, 'fail')
  assert.match(livery.note, /patrol-livery-front/)
})

await test('trim-specks: no front frame, or a car with no hero entry, is unmeasured', async () => {
  assert.equal((await trimSpecks.run({ id: 'patrol', captureDir: capture({}) })).status, 'unmeasured')
  assert.equal((await trimSpecks.run({ id: 'steiner', captureDir: capture({ 'podium-black-front': grille(() => {}) }) })).status, 'pass')
  assert.equal((await trimSpecks.run({ id: 'no-such-car', captureDir: capture({ 'podium-white-front': grille(() => {}) }) })).status, 'unmeasured')
})

await test('lamp geometry helpers', () => {
  const img = frame(lamps(WHITE, 8, 8))
  const e = lampExtent(img, (d, i) => d[i] > 200)
  assert.ok(Math.abs(e.span - (200 + 16)) <= 2, `${e.span}`)
  const b = roadBands(img, e)
  assert.ok(b.road[1] > e.yB && b.road[3] <= H)
  assert.equal(lampExtent(frame((set) => disc(set, 640, 300, 8, WHITE)), (d, i) => d[i] > 200), null)
  const bar = lampExtent(frame((set) => rect(set, 520, 300, 760, 312, WHITE)), (d, i) => d[i] > 200)
  assert.ok(bar && bar.span >= 230, `wide single light bar counts as lit extent (${bar?.span})`)
})

await test('the capture spec asks for the four night shots (and the strobe pair for the patrol) and the two day shots, in a livery for the patrol', () => {
  const spec = lightsSpec('patrol')
  assert.deepEqual(spec.shots.map((s) => s.name), ['night-head-on', 'night-head-off', 'night-tail-on', 'night-tail-off', 'night-strobe-red', 'night-strobe-blue', 'podium-white-front', 'podium-white-rear'])
  assert.deepEqual(spec.shots.slice(0, 6).map((s) => s.variant), Array(6).fill('patrol'))
  assert.deepEqual(spec.shots.slice(0, 6).map((s) => s.strobe), ['off', 'off', 'off', 'off', 'red', 'blue'], 'the lamp pairs pin the strobes dark; the strobe pair pins each colour lit')
  assert.equal(lightsSpec('suv').shots[0].variant, undefined)
  assert.deepEqual(lightsSpec('suv').shots.map((s) => s.name), ['night-head-on', 'night-head-off', 'night-tail-on', 'night-tail-off', 'podium-white-front', 'podium-white-rear'], 'a car with no livery has no strobe shots')
  assert.throws(() => lightsSpec('nope'), /not a hero vehicle/)
  assert.deepEqual(lightsSpec('suv').shots.slice(0, 4).map((s) => s.preset), ['night-front-axis', 'night-front-axis', 'night-rear-axis', 'night-rear-axis'])
})

await test('every gate has the shared shape', () => {
  const mine = GATES.filter((g) => ['night-lamps', 'night-spill', 'trim-specks'].includes(g.id))
  assert.deepEqual(mine.map((g) => g.id), ['night-lamps', 'night-spill', 'trim-specks'], 'the merged list holds the lamp lane\'s three gates')
  for (const g of mine) {
    assert.ok(Array.isArray(g.defects) && g.defects.length && g.reads === 'capture' && typeof g.run === 'function', g.id)
  }
})

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log(`${passed} passed`)
