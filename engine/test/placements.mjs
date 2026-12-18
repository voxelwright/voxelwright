#!/usr/bin/env node
// Advertising placements verification (#1867):
// 1. Validation refuses bad placement entries by name; sealed arbitrary-bearing voxel frames leave zero holes
//    and never protrude past the face plane.
// 2. Three placements (wall at 17 deg, posts at 91 deg, roof at 248 deg with 5 deg tilt) viewed from 3 camera
//    angles each land all four face corners within 1.5 px of `world.py`'s `View.project()`.
// 3. Negative control: turning a face by 2 degrees fails the 1.5 px bar.
// 4. Live swap via `realm.signs.set(id, { image } -> { text } -> { video } -> null)` keeps corners fixed,
//    changes pixels inside the face (with cover-crop, no stretch, clean blank panel on null), leaves pixels
//    outside unchanged, and carving the backing punches a hole in the picture.
//
// 5. In a build with shop names (engine/bay/recon/README.md "Shop names"): they hang without a switch, none is in
//    `realm.signs`, and the largest ones show their own picture where the list puts them.
//
//   node engine/test/placements.mjs [--dist <sf-dist>] [--headed]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { placementBasis, placementCornersMetres, shapePlacement, wrongPlacements } from '../page/placements.ts'
import { arg, CHROME, has, here, launchChrome, turn } from './kit.mjs'
import { overlay } from './sf-overlay.mjs'

const MAX_CORNER_ERR_PX = 1.5
/** Files and photographs keep NAVD88; the city stands 1 m lower in numbers, so the page's camera does too. A face hung without that lands far outside the bar. */
const city = ([x, y, z]) => [x, y - 1, z]
const RECON_DIR = resolve(here, 'bay/recon')
const RECON_PY = join(homedir(), '.village', 'engine', 'bay', 'recon-1867', 'venv', 'bin', 'python')
const failures = []
const check = (ok, msg) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}`)
  if (!ok) failures.push(msg)
}

function resolveDist() {
  const explicit = arg('dist', null)
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(here, explicit)
  const candidates = [
    process.env.ENGINE_SF_DIST,
    join(homedir(), '.cache', 'vw-1867', 'dist-base'),
    join(here, 'dist-sf'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(join(dir, 'sf', 'index.html'))) return dir
  }
  throw new Error(`No built SF dist found (checked ${candidates.join(', ')}); pass --dist <dir>`)
}

/** Exact pinhole basis & projection matching `engine/bay/recon/world.py`'s `View.project`. */
function cameraBasis(heading, pitch) {
  const ch = Math.cos(heading), sh = Math.sin(heading)
  const cp = Math.cos(pitch), sp = Math.sin(pitch)
  const forward = [sh * cp, sp, -ch * cp]
  const right = [ch, 0, sh]
  const up = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ]
  return { forward, right, up }
}

function projectPoint(shot, pt) {
  const { forward, right, up } = cameraBasis(shot.heading, shot.pitch)
  const vx = pt[0] - shot.centre[0]
  const vy = pt[1] - shot.centre[1]
  const vz = pt[2] - shot.centre[2]
  const d = vx * forward[0] + vy * forward[1] + vz * forward[2]
  if (!(d > 0)) return [NaN, NaN, d]
  return [
    shot.w / 2 + (shot.f * (vx * right[0] + vy * right[1] + vz * right[2])) / d,
    shot.h / 2 - (shot.f * (vx * up[0] + vy * up[1] + vz * up[2])) / d,
    d,
  ]
}

/** Build a pinhole camera looking straight at `face.centre` from `dist` m away at horizontal azimuth offset `azDeg` and elevation `elDeg`. */
function cameraLookingAt(face, dist, azDeg, elDeg, w = 960, h = 720, f = 650) {
  const b = placementBasis(face)
  const az = (azDeg * Math.PI) / 180
  const el = (elDeg * Math.PI) / 180
  const ca = Math.cos(az), sa = Math.sin(az)
  const ce = Math.cos(el), se = Math.sin(el)
  // Direction from face centre toward camera.
  const dirX = (b.normal[0] * ca + b.right[0] * sa) * ce + b.up[0] * se
  const dirY = (b.normal[1] * ca + b.right[1] * sa) * ce + b.up[1] * se
  const dirZ = (b.normal[2] * ca + b.right[2] * sa) * ce + b.up[2] * se
  const len = Math.hypot(dirX, dirY, dirZ) || 1
  const cx = face.centre[0] + (dirX / len) * dist
  const cy = face.centre[1] + (dirY / len) * dist
  const cz = face.centre[2] + (dirZ / len) * dist
  // Camera forward points from camera to face centre.
  const fx = -dirX / len, fy = -dirY / len, fz = -dirZ / len
  const heading = Math.atan2(fx, -fz)
  const pitch = Math.asin(Math.max(-1, Math.min(1, fy)))
  return { centre: [cx, cy, cz], heading, pitch, w, h, f }
}

/** Cross-check JS `projectPoint` against Python `engine/bay/recon/world.py`'s `View.project()`. */
function verifyProjectionWithWorldPy(cases) {
  if (!existsSync(RECON_PY) || !existsSync(join(RECON_DIR, 'world.py'))) {
    console.log('  note: recon Python venv absent; skipping direct world.py subprocess cross-check')
    return
  }
  const py = `
import json, sys, numpy as np
sys.path.insert(0, ${JSON.stringify(RECON_DIR)})
import world
cases = json.loads(sys.stdin.read())
out = []
for c in cases:
  v = world.View(c["centre"], np.eye(3), c["heading"], c["pitch"], c["w"], c["h"], c["f"])
  xs, ys, ds = v.project(np.array(c["points"], float))
  out.append([[float(x), float(y), float(d)] for x, y, d in zip(xs, ys, ds)])
print(json.dumps(out))
`
  const raw = execFileSync(RECON_PY, ['-c', py], { input: JSON.stringify(cases), encoding: 'utf8', timeout: 15_000 })
  const pyOut = JSON.parse(raw)
  let maxDiff = 0
  for (let i = 0; i < cases.length; i++) {
    for (let k = 0; k < cases[i].points.length; k++) {
      const js = projectPoint(cases[i], cases[i].points[k])
      const p = pyOut[i][k]
      const err = Math.hypot(js[0] - p[0], js[1] - p[1])
      if (err > maxDiff) maxDiff = err
    }
  }
  check(maxDiff < 1e-6, `JS projection matches engine/bay/recon/world.py View.project (max diff ${maxDiff.toExponential(2)} px)`)
}

// ── 1. Pure offline unit checks (validation + watertight arbitrary-bearing rasterization) ──
console.log('1. Placement validation & sealed voxel geometry')
const PLACEMENTS = [
  {
    id: 'ad-wall-17',
    kind: 'wall',
    mount: 'facade',
    host: 'way/901',
    face: { centre: [50960.0, 48.0, 70820.0], turn: 17, tilt: 0, size: [4.2, 2.8] },
    frame: { border: 0.25, deep: 0.3, posts: [] },
    light: 'none',
    source: 'seen',
    evidence: [{ image: 'img-1', taken: 1700000000000, corners: [[0, 0], [1, 0], [1, 1], [0, 1]] }],
    error_cm: 2.1,
    state: 'standing',
  },
  {
    id: 'ad-posts-91',
    kind: 'billboard',
    mount: 'freestanding',
    host: null,
    face: { centre: [50985.0, 48.0, 70835.0], turn: 91, tilt: 0, size: [5.4, 2.8] },
    frame: { border: 0.3, deep: 0.5, posts: [[50984.3, 41.0, 46.6, 70833.4], [50984.3, 41.0, 46.6, 70836.6]] },
    light: 'front',
    source: 'seen',
    evidence: [{ image: 'img-2', taken: 1700000000000, corners: [[0, 0], [1, 0], [1, 1], [0, 1]] }],
    error_cm: 3.4,
    state: 'standing',
  },
  {
    id: 'ad-roof-248',
    kind: 'digital',
    mount: 'roof',
    host: 'way/902',
    face: { centre: [50965.0, 50.0, 70855.0], turn: 248, tilt: 5, size: [4.8, 2.6] },
    frame: { border: 0.25, deep: 0.5, posts: [] },
    light: 'led',
    source: 'seen',
    evidence: [{ image: 'img-3', taken: 1700000000000, corners: [[0, 0], [1, 0], [1, 1], [0, 1]] }],
    error_cm: 1.8,
    state: 'standing',
  },
]

// Negative control: physically turned by +2 degrees from 91 deg (93 deg), placed cleanly nearby.
const TURNED_NEG = {
  ...PLACEMENTS[1],
  id: 'ad-turned-93',
  face: { ...PLACEMENTS[1].face, centre: [51015.0, 48.0, 70835.0], turn: 93 },
  frame: { border: 0.3, deep: 0.5, posts: [[51014.3, 41.0, 46.6, 70833.4], [51014.3, 41.0, 46.6, 70836.6]] },
}

const BAD_ENTRY = {
  id: 'ad-bad-entry',
  kind: 'billboard',
  mount: 'roof',
  host: null,
  face: { centre: [50970, 40, 70830], turn: 45, tilt: 0, size: [-2, 0] },
  frame: { border: 0.2, deep: 0.3, posts: [] },
  light: 'laser',
  source: 'seen',
  evidence: [],
  error_cm: -1,
  state: 'standing',
}

const GONE_ENTRY = {
  ...PLACEMENTS[0],
  id: 'ad-gone-entry',
  face: { ...PLACEMENTS[0].face, centre: [50950.0, 48.0, 70810.0] },
  state: 'gone',
}

// Where each face's corners are in the world, metres, bottom left, bottom right, top right, top left: written out from the
// frame alone (x east, y up, z south; a face looks along its bearing), so that the page's own basis is not what says so.
const CORNERS = {
  'ad-wall-17': [[50962.0082, 46.6, 70820.614], [50957.9918, 46.6, 70819.386], [50957.9918, 49.4, 70819.386], [50962.0082, 49.4, 70820.614]],
  'ad-posts-91': [[50984.9529, 46.6, 70837.6996], [50985.0471, 46.6, 70832.3004], [50985.0471, 49.4, 70832.3004], [50984.9529, 49.4, 70837.6996]],
  'ad-roof-248': [[50963.9959, 48.7049, 70852.8172], [50965.794, 48.7049, 70857.2677], [50966.0041, 51.2951, 70857.1828], [50964.206, 51.2951, 70852.7323]],
}
// The face that hangs turned to 93 degrees, had it been hung at 91 as it was asked.
const UNTURNED = [[51014.9529, 46.6, 70837.6996], [51015.0471, 46.6, 70832.3004], [51015.0471, 49.4, 70832.3004], [51014.9529, 49.4, 70837.6996]]
for (const [name, face, want] of [...PLACEMENTS.map((p) => [p.id, p.face, CORNERS[p.id]]), ['ad-turned-93 unturned', { ...TURNED_NEG.face, turn: 91 }, UNTURNED]]) {
  const off = Math.max(...placementCornersMetres(face).flatMap((c, k) => c.map((v, a) => Math.abs(v - want[k][a]))))
  check(off < 2e-4, `${name}: the page puts its corners where they are written (${off.toExponential(1)} m off)`)
}

check(wrongPlacements({ version: 1, placements: PLACEMENTS }).length === 0, 'valid placements file passes wrongPlacements()')
const badErrs = wrongPlacements({ version: 1, placements: [...PLACEMENTS, BAD_ENTRY] })
check(
  badErrs.length >= 3 && badErrs.every((e) => e.includes('ad-bad-entry')),
  `wrongPlacements() refuses bad entry by name (${badErrs.length} errors naming ad-bad-entry)`,
)

for (const p of PLACEMENTS) {
  const sh = shapePlacement(p)
  const cellSet = new Set()
  for (let i = 0; i < sh.runs.length; i += 5) {
    for (let x = sh.runs[i]; x < sh.runs[i + 1]; x++) cellSet.add(`${x},${sh.runs[i + 2]},${sh.runs[i + 3]}`)
  }
  const b = sh.basis
  // Dense grid behind face must be 100% sealed (no stair-step pinholes at 17, 91, 248 deg).
  let samples = 0, hits = 0
  for (let iu = 0; iu <= 20; iu++) {
    for (let iv = 0; iv <= 12; iv++) {
      const lu = ((iu / 20) - 0.5) * (b.wide - 0.4)
      const lv = ((iv / 12) - 0.5) * (b.tall - 0.4)
      const px = b.centre[0] + b.right[0] * lu + b.up[0] * lv + b.normal[0] * sh.wSample
      const py = b.centre[1] + b.right[1] * lu + b.up[1] * lv + b.normal[1] * sh.wSample
      const pz = b.centre[2] + b.right[2] * lu + b.up[2] * lv + b.normal[2] * sh.wSample
      samples++
      if (cellSet.has(`${Math.floor(px)},${Math.floor(py)},${Math.floor(pz)}`)) hits++
    }
  }
  // Zero cells may protrude in front of the face plane inside the face rectangle.
  let proud = 0
  const rN = 0.5 * (Math.abs(b.normal[0]) + Math.abs(b.normal[1]) + Math.abs(b.normal[2]))
  for (let i = 0; i < sh.runs.length; i += 5) {
    const y = sh.runs[i + 2], z = sh.runs[i + 3]
    for (let x = sh.runs[i]; x < sh.runs[i + 1]; x++) {
      const dx = x + 0.5 - b.centre[0], dy = y + 0.5 - b.centre[1], dz = z + 0.5 - b.centre[2]
      const lw = dx * b.normal[0] + dy * b.normal[1] + dz * b.normal[2]
      if (lw + rN > 0.01) {
        const lu = dx * b.right[0] + dy * b.right[1] + dz * b.right[2]
        const lv = dx * b.up[0] + dy * b.up[1] + dz * b.up[2]
        if (Math.abs(lu) < b.wide * 0.5 && Math.abs(lv) < b.tall * 0.5) proud++
      }
    }
  }
  check(hits === samples && proud === 0, `${p.id} (turn ${p.face.turn} deg, tilt ${p.face.tilt} deg): ${hits}/${samples} backing sealed, ${proud} proud cells, ${sh.cellCount} total cells`)
}

// Plan the 9 nominal shots + 1 negative-control shot and cross-check projection against world.py.
const ANGLES = [
  { tag: 'center', az: 0, el: 0, dist: 10.5 },
  { tag: 'left', az: -30, el: 7, dist: 11.5 },
  { tag: 'right', az: 30, el: -7, dist: 11.5 },
]
const nominalShots = []
for (const p of PLACEMENTS) {
  for (const ang of ANGLES) {
    const shot = cameraLookingAt(p.face, ang.dist, ang.az, ang.el)
    nominalShots.push({ placement: p, tag: `${p.id}_${ang.tag}`, shot, cornersM: CORNERS[p.id] })
  }
}
const negUnturnedFace = { ...TURNED_NEG.face, turn: 91 }
const negShot = cameraLookingAt(negUnturnedFace, 10.5, 32, 0)
verifyProjectionWithWorldPy([
  ...nominalShots.map((s) => ({ ...s.shot, points: s.cornersM })),
  { ...negShot, points: UNTURNED },
])

// ── 2. Live WebGPU SF realm verification ──
console.log('2. Live SF realm: corner projection, 2-degree failure, live swaps & breaking')
const distDir = resolveDist()
const testPayload = JSON.stringify({ version: 1, placements: [...PLACEMENTS, TURNED_NEG, BAD_ENTRY, GONE_ENTRY] })
const site = await overlay(distDir, here, {
  extraHandler: (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    if (pathname === '/sf/placements-test.json') {
      const body = Buffer.from(testPayload)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length })
      res.end(body)
      return true
    }
    return false
  },
})

const back = await turn()
const t0 = Date.now()
const onSig = (sig) => { console.error(`stopped by ${sig}`); back(); site.stop(); process.exit(1) }
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

const browser = await launchChrome({ ...CHROME, headless: !has('headed') })
try {
  const W = 960, H = 720, F = 650
  const fovDeg = (2 * Math.atan(H / (2 * F)) * 180) / Math.PI
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const pageErrors = []
  const consoleMsgs = []
  page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('  [pageerror]', e.message) })
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') { consoleMsgs.push(`[${m.type()}] ${m.text()}`); console.error(`  [${m.type()}]`, m.text()) } })

  const firstCam = nominalShots[0].shot
  const query = new URLSearchParams({
    first: '0', arrival: '0', boards: '0', street: '0', people: '0', garages: '0',
    sound: '0', music: '0', rest: '0', scale: '1', taa: '0', taa_sharp: '0', roll: '0',
    tier: 'desktop', quality: 'high', hour: '14',
    at: city(firstCam.centre).join(','),
    look: `${(firstCam.heading * 180) / Math.PI},${(firstCam.pitch * 180) / Math.PI}`,
    fov: String(fovDeg),
    placements: 'placements-test.json',
  })
  await page.goto(`${site.url}/sf/index.html?${query.toString()}`)
  try {
    await page.waitForFunction(() => Boolean(globalThis.engine?.seen?.whole > 0 && globalThis.engine?.placements), null, { timeout: 45_000 })
  } catch (err) {
    const diag = await page.evaluate(() => ({
      hasEngine: !!globalThis.engine,
      seen: globalThis.engine?.seen ?? null,
      hasPlacements: !!globalThis.engine?.placements,
      coverClass: document.getElementById('loading')?.className ?? null,
      worldStats: globalThis.engine?.world?.stats ?? null,
      url: location.href,
    })).catch(() => null)
    throw new Error(`Boot timeout (${err.message}); diag=${JSON.stringify(diag)}; console=${JSON.stringify(consoleMsgs.slice(-10))}`)
  }

  await page.addStyleTag({
    content: '#hud, #aim, #boom, #tools, #over, #where, #loading, #realm, #first, #lobby-tag { display: none !important; visibility: hidden !important; }',
  })
  const bootCoverDiag = await page.evaluate(() => {
    const e = globalThis.engine
    const cover = document.getElementById('loading')
    const coverClass = cover?.className ?? null
    // Ensure the loading cover never throttles offscreen test draws to 4 Hz while hidden via CSS.
    if (cover && !cover.classList.contains('done')) cover.classList.add('done')
    if (e.me?.on) e.me.walk(false)
    e.pickTool?.(-1)
    if (e.street) e.street.enabled = false
    if (e.neighborhood) e.neighborhood.enabled = false
    if (e.march && 'sparseVis' in e.march) e.march.sparseVis = false
    if (e.march?.air) e.march.air.clouds = 0
    if (e.volClouds) e.volClouds.enabled = false
    if (e.froxelFog) e.froxelFog.enabled = false
    if (e.gi) e.gi.enabled = false
    e.taa.enabled = false
    e.taa.sharpness = 0
    e.scale = 1
    e.fog = 0
    e.rain = 0
    e.realmControls?.sky?.set?.('clear')
    e.hour = 14
    return { coverClass, frames: e.frames, stats: e.world.stats, spoiled: e.march.sun?.spoiled ?? 0, settling: e.settling }
  })
  console.log(`  boot: cover=${JSON.stringify(bootCoverDiag.coverClass)} frames=${bootCoverDiag.frames} ready=${bootCoverDiag.stats.ready} spoiled=${bootCoverDiag.spoiled}`)

  // Wait for world edits from placements to settle cleanly.
  try {
    await page.waitForFunction(() => {
      const e = globalThis.engine, s = e.world.stats
      return s.wanted === 0 && s.stale === 0 && s.ready > 0 && !e.settling && (e.march.sun?.spoiled ?? 0) === 0
    }, null, { timeout: 30_000 })
  } catch (err) {
    const diag = await page.evaluate(() => ({
      stats: globalThis.engine?.world?.stats,
      settling: globalThis.engine?.settling,
      spoiled: globalThis.engine?.march?.sun?.spoiled,
      frames: globalThis.engine?.frames,
      resting: globalThis.engine?.resting,
      coverClass: document.getElementById('loading')?.className ?? null,
    })).catch(() => null)
    throw new Error(`Settle timeout (${err.message}); diag=${JSON.stringify(diag)}`)
  }

  // Verify runtime validation & sign registration.
  const bootInfo = await page.evaluate(() => {
    const p = globalThis.engine.placements
    const list = globalThis.realm.signs.list()
    return { stats: p.stats(), signIds: list.map((s) => s.id) }
  })
  check(bootInfo.stats.standing === 4, `4 standing placements mounted (${bootInfo.stats.standing}); gone entry skipped`)
  check(
    bootInfo.stats.refused.some((r) => r.includes('ad-bad-entry')),
    `runtime refused bad placement by name (${bootInfo.stats.refused.length} errors)`,
  )
  check(
    ['ad-wall-17', 'ad-posts-91', 'ad-roof-248', 'ad-turned-93'].every((id) => bootInfo.signIds.includes(id))
      && !bootInfo.signIds.includes('ad-bad-entry') && !bootInfo.signIds.includes('ad-gone-entry'),
    `realm.signs registered exact standing placements (${bootInfo.signIds.join(', ')})`,
  )

  // Install in-page helpers: solid magenta PNG, test artwork PNG, and sub-pixel blind 4-corner quad detector.
  await page.evaluate(() => {
    const makePng = (w, h, draw) => {
      const c = document.createElement('canvas')
      c.width = w; c.height = h
      draw(c.getContext('2d'), w, h)
      return c.toDataURL('image/png')
    }
    globalThis.__adTest = {
      magentaUrl: makePng(32, 32, (ctx, w, h) => { ctx.fillStyle = '#ff00ff'; ctx.fillRect(0, 0, w, h) }),
      wideArtUrl: makePng(512, 256, (ctx, w, h) => {
        ctx.fillStyle = '#1830a8'; ctx.fillRect(0, 0, w / 2, h / 2)
        ctx.fillStyle = '#d62828'; ctx.fillRect(w / 2, 0, w / 2, h / 2)
        ctx.fillStyle = '#2a9d8f'; ctx.fillRect(0, h / 2, w / 2, h / 2)
        ctx.fillStyle = '#f4a261'; ctx.fillRect(w / 2, h / 2, w / 2, h / 2)
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 10; ctx.strokeRect(18, 18, w - 36, h - 36)
      }),
      async waitFrames(n = 4) {
        const e = globalThis.engine
        for (let i = 0; i < n; i++) {
          await new Promise((resolveFrame) => {
            let off = () => {}
            off = e.watch(() => { off(); queueMicrotask(resolveFrame) })
          })
        }
      },
      /** The world at the eye is all here: its own cells, the sun's maps and the far town, for ten frames running. A picture before that has coarse blocks before a sign, or hills that still fill in. */
      async settled(ms = 20_000) {
        const until = performance.now() + ms
        for (let calm = 0; calm < 10;) {
          if (performance.now() > until) throw new Error(`the world did not settle in ${ms} ms: ${JSON.stringify(globalThis.engine.world.stats)}`)
          await this.waitFrames(1)
          const e = globalThis.engine, w = e.world.stats
          calm = w.wanted === 0 && w.stale === 0 && w.ready > 0 && !e.settling && (e.march.sun?.spoiled ?? 0) === 0 && (e.far?.stats?.coming ?? 0) === 0 ? calm + 1 : 0
        }
      },
      async captureRgba() {
        const e = globalThis.engine
        await new Promise((resolveFrame) => {
          let off = () => {}
          off = e.watch(() => { off(); queueMicrotask(resolveFrame) })
        })
        const c = document.querySelector('body > canvas') ?? document.querySelector('canvas')
        const url = c.toDataURL('image/png')
        const img = new Image()
        img.src = url
        await img.decode()
        const tmp = document.createElement('canvas')
        tmp.width = c.width; tmp.height = c.height
        const ctx = tmp.getContext('2d')
        ctx.drawImage(img, 0, 0)
        const data = ctx.getImageData(0, 0, tmp.width, tmp.height).data
        tmp.width = 0; tmp.height = 0
        return { w: c.width, h: c.height, data }
      },
      /**
       * Blindly detects the 4 corners of the largest vivid-magenta face quad in RGBA image data
       * by finding the largest connected component, extracting its convex hull's 4 extreme vertices,
       * fitting each of the 4 straight boundary edges from inside/outside pixel-grid edge midpoints,
       * and intersecting adjacent edge lines. Zero peeking at predicted coordinates.
       */
      detectMagentaCorners({ w, h, data }) {
        const mask = new Uint8Array(w * h)
        for (let i = 0, p = 0; i < w * h; i++, p += 4) {
          const r = data[p], g = data[p + 1], b = data[p + 2]
          if (r - g > 38 && b - g > 38 && r > 60 && b > 60) mask[i] = 1
        }
        const seen = new Uint8Array(w * h)
        let best = null
        const q = []
        for (let idx = 0; idx < w * h; idx++) {
          if (!mask[idx] || seen[idx]) continue
          seen[idx] = 1
          q.length = 0; q.push(idx)
          let head = 0
          const comp = []
          while (head < q.length) {
            const cur = q[head++]
            comp.push(cur)
            const x = cur % w, y = (cur - x) / w
            if (x > 0 && mask[cur - 1] && !seen[cur - 1]) { seen[cur - 1] = 1; q.push(cur - 1) }
            if (x + 1 < w && mask[cur + 1] && !seen[cur + 1]) { seen[cur + 1] = 1; q.push(cur + 1) }
            if (y > 0 && mask[cur - w] && !seen[cur - w]) { seen[cur - w] = 1; q.push(cur - w) }
            if (y + 1 < h && mask[cur + w] && !seen[cur + w]) { seen[cur + w] = 1; q.push(cur + w) }
          }
          if (!best || comp.length > best.length) best = comp
        }
        if (!best || best.length < 40) return null
        const inBest = new Uint8Array(w * h)
        for (const idx of best) inBest[idx] = 1

        // Collect boundary points (midpoints between inside pixel center and 4-connected outside neighbor).
        const edgePts = []
        const hullSrc = []
        for (const idx of best) {
          const x = idx % w, y = (idx - x) / w
          const l = x > 0 && inBest[idx - 1]
          const r = x + 1 < w && inBest[idx + 1]
          const u = y > 0 && inBest[idx - w]
          const d = y + 1 < h && inBest[idx + w]
          if (l && r && u && d) continue
          hullSrc.push([x + 0.5, y + 0.5])
          if (!l) edgePts.push([x, y + 0.5])
          if (!r) edgePts.push([x + 1, y + 0.5])
          if (!u) edgePts.push([x + 0.5, y])
          if (!d) edgePts.push([x + 0.5, y + 1])
        }

        // Andrew's monotone chain convex hull.
        hullSrc.sort((a, b) => a[0] - b[0] || a[1] - b[1])
        const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
        const lower = [], upper = []
        for (const p of hullSrc) {
          while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop()
          lower.push(p)
        }
        for (let i = hullSrc.length - 1; i >= 0; i--) {
          const p = hullSrc[i]
          while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop()
          upper.push(p)
        }
        const hull = lower.slice(0, -1).concat(upper.slice(0, -1))
        if (hull.length < 4) return null

        // Longest diagonal (A, C), then farthest point on each side (B, D).
        let ai = 0, ci = 1, maxD2 = -1
        for (let i = 0; i < hull.length; i++) {
          for (let j = i + 1; j < hull.length; j++) {
            const d2 = (hull[i][0] - hull[j][0]) ** 2 + (hull[i][1] - hull[j][1]) ** 2
            if (d2 > maxD2) { maxD2 = d2; ai = i; ci = j }
          }
        }
        const A = hull[ai], C = hull[ci]
        const dx = C[0] - A[0], dy = C[1] - A[1]
        let B = A, D = C, maxPos = -1, maxNeg = -1
        for (const p of hull) {
          const s = dx * (p[1] - A[1]) - dy * (p[0] - A[0])
          if (s > maxPos) { maxPos = s; B = p }
          if (-s > maxNeg) { maxNeg = -s; D = p }
        }
        const rough = [A, B, C, D]

        // Refine each of the 4 sides via TLS line fit on boundary edge midpoints away from corners.
        const fitLine = (p0, p1) => {
          const ex = p1[0] - p0[0], ey = p1[1] - p0[1], len = Math.hypot(ex, ey) || 1
          const ux = ex / len, uy = ey / len
          const nx = -uy, ny = ux
          const pts = []
          for (const qPt of edgePts) {
            const rx = qPt[0] - p0[0], ry = qPt[1] - p0[1]
            const along = rx * ux + ry * uy
            if (along < len * 0.12 || along > len * 0.88) continue
            const perp = Math.abs(rx * nx + ry * ny)
            if (perp <= 2.5) pts.push(qPt)
          }
          if (pts.length < 4) return { a: nx, b: ny, c: -(nx * p0[0] + ny * p0[1]) }
          let mx = 0, my = 0
          for (const p of pts) { mx += p[0]; my += p[1] }
          mx /= pts.length; my /= pts.length
          let sxx = 0, syy = 0, sxy = 0
          for (const p of pts) {
            const vx = p[0] - mx, vy = p[1] - my
            sxx += vx * vx; syy += vy * vy; sxy += vx * vy
          }
          // Smallest eigenvector of 2x2 covariance gives line normal (a, b).
          const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy) + Math.PI / 2
          const a = Math.cos(theta), b = Math.sin(theta)
          return { a, b, c: -(a * mx + b * my) }
        }
        const lines = [0, 1, 2, 3].map((k) => fitLine(rough[k], rough[(k + 1) % 4]))
        const intersect = (l1, l2) => {
          const det = l1.a * l2.b - l2.a * l1.b
          if (Math.abs(det) < 1e-8) return null
          return [(l1.b * l2.c - l2.b * l1.c) / det, (l2.a * l1.c - l1.a * l2.c) / det]
        }
        const refined = [0, 1, 2, 3].map((k) => intersect(lines[(k + 3) % 4], lines[k]) ?? rough[k])
        return { corners: refined, pixels: best.length }
      },
    }
  })

  // Set all 4 standing placements to vivid magenta for exact corner localization.
  await page.evaluate(async () => {
    const url = globalThis.__adTest.magentaUrl
    for (const id of ['ad-wall-17', 'ad-posts-91', 'ad-roof-248', 'ad-turned-93']) {
      globalThis.realm.signs.set(id, { image: url })
    }
    await globalThis.__adTest.waitFrames(2)
  })

  function matchCornerError(detected, predicted) {
    const sortByAngle = (pts) => {
      const mx = pts.reduce((s, p) => s + p[0], 0) / 4
      const my = pts.reduce((s, p) => s + p[1], 0) / 4
      return [...pts].sort((a, b) => Math.atan2(a[1] - my, a[0] - mx) - Math.atan2(b[1] - my, b[0] - mx))
    }
    const d = sortByAngle(detected), p = sortByAngle(predicted)
    let bestMax = Infinity
    for (let shift = 0; shift < 4; shift++) {
      let curMax = 0
      for (let k = 0; k < 4; k++) {
        const e = Math.hypot(d[(k + shift) % 4][0] - p[k][0], d[(k + shift) % 4][1] - p[k][1])
        if (e > curMax) curMax = e
      }
      if (curMax < bestMax) bestMax = curMax
    }
    return bestMax
  }

  const measureShot = async (id, shot, expectedCornersM) => {
    const res = await page.evaluate(async ({ id, centre, heading, pitch, fovDeg }) => {
      const e = globalThis.engine
      Object.assign(e.pose, { x: centre[0], y: centre[1], z: centre[2], yaw: heading, pitch })
      delete e.pose.tilt
      e.fov = fovDeg
      e.scale = 1
      const deadline = performance.now() + 4000
      while (!e.placements.ready(id) && performance.now() < deadline) {
        await globalThis.__adTest.waitFrames(1)
      }
      await globalThis.__adTest.settled()
      const img = await globalThis.__adTest.captureRgba()
      return globalThis.__adTest.detectMagentaCorners(img)
    }, { id, centre: city(shot.centre), heading: shot.heading, pitch: shot.pitch, fovDeg })
    const predicted = expectedCornersM.map((pt) => projectPoint(shot, pt).slice(0, 2))
    if (!res) return { err: Infinity, pixels: 0, detected: null, predicted }
    return { err: matchCornerError(res.corners, predicted), pixels: res.pixels, detected: res.corners, predicted }
  }

  let worstNominalErr = 0
  for (const s of nominalShots) {
    const m = await measureShot(s.placement.id, s.shot, s.cornersM)
    if (m.err > worstNominalErr) worstNominalErr = m.err
    if (m.err > MAX_CORNER_ERR_PX) {
      console.log(`    diag ${s.tag}: pixels=${m.pixels} det=${JSON.stringify(m.detected?.map(p => p.map(v => +v.toFixed(1))))} pred=${JSON.stringify(m.predicted.map(p => p.map(v => +v.toFixed(1))))}`)
    }
    check(
      m.err <= MAX_CORNER_ERR_PX,
      `${s.tag} (turn ${s.placement.face.turn} deg): max 4-corner error ${m.err.toFixed(2)} px <= ${MAX_CORNER_ERR_PX} px (${m.pixels} px)`,
    )
  }

  // Negative control: ad-turned-93 is physically turned +2 deg vs expected 91 deg corners -> MUST FAIL > 1.5 px!
  const negRes = await measureShot(TURNED_NEG.id, negShot, UNTURNED)
  check(
    Number.isFinite(negRes.err) && negRes.err > MAX_CORNER_ERR_PX,
    `negative control (+2 deg turn): fails corner bar as required (${negRes.err.toFixed(2)} px > ${MAX_CORNER_ERR_PX} px)`,
  )

  // ── 3. Dynamic content swap test: picture -> words -> video -> none ──
  console.log('3. Live content swap: picture -> words -> video -> none (fixed camera, zero city rebuild)')
  const swapTarget = PLACEMENTS[0]
  const swapShot = cameraLookingAt(swapTarget.face, 9.0, 12, 0)
  const swapPredicted = CORNERS[swapTarget.id].map((pt) => projectPoint(swapShot, pt).slice(0, 2))
  const swapResult = await page.evaluate(async ({ id, shot, fovDeg, pred }) => {
    const e = globalThis.engine
    const editsBefore = e.world.editCount
    Object.assign(e.pose, { x: shot.centre[0], y: shot.centre[1], z: shot.centre[2], yaw: shot.heading, pitch: shot.pitch })
    delete e.pose.tilt
    e.fov = fovDeg
    e.scale = 1

    // Point-in-convex-quad and signed distance to quad boundary (positive = inside, negative = outside).
    const sortPoly = (pts) => {
      const mx = pts.reduce((s, p) => s + p[0], 0) / 4
      const my = pts.reduce((s, p) => s + p[1], 0) / 4
      return [...pts].sort((a, b) => Math.atan2(a[1] - my, a[0] - mx) - Math.atan2(b[1] - my, b[0] - mx))
    }
    const poly = sortPoly(pred)
    const edges = [0, 1, 2, 3].map((k) => {
      const a = poly[k], b = poly[(k + 1) % 4]
      const ex = b[0] - a[0], ey = b[1] - a[1], len = Math.hypot(ex, ey) || 1
      // Inward normal for CCW-sorted screen coordinates (y down -> clockwise in screen space -> inward normal is (-ey/len, ex/len)).
      const nx = -ey / len, ny = ex / len
      return { ax: a[0], ay: a[1], nx, ny }
    })
    const signedDist = (x, y) => {
      let minD = Infinity
      for (const ed of edges) {
        const d = (x - ed.ax) * ed.nx + (y - ed.ay) * ed.ny
        if (d < minD) minD = d
      }
      return minD
    }

    const captureState = async (waitMs = 80) => {
      const deadline = performance.now() + 4000
      while (!e.placements.ready(id) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
      await globalThis.__adTest.waitFrames(2)
      return globalThis.__adTest.captureRgba()
    }

    await globalThis.__adTest.settled()
    // State 0: vivid magenta baseline to verify exact corners before swaps.
    globalThis.realm.signs.set(id, { image: globalThis.__adTest.magentaUrl })
    const magBefore = await captureState(80)
    const cornersBefore = globalThis.__adTest.detectMagentaCorners(magBefore)?.corners ?? null

    // State 1: picture (2:1 wide image on 1.5:1 face -> cover-cropped, not stretched).
    globalThis.realm.signs.set(id, { image: globalThis.__adTest.wideArtUrl })
    const imgFrame = await captureState(260)

    // State 2: words.
    globalThis.realm.signs.set(id, { text: 'WE RAISED $400 MILLION\nTo determine what we do.\nBillboard 173 of 400' })
    const textFrame = await captureState(300)

    // State 3: live video via captureStream.
    const vc = document.createElement('canvas')
    vc.width = 256; vc.height = 172
    const vctx = vc.getContext('2d')
    let tick = 0
    const drawVid = () => {
      tick++
      vctx.fillStyle = tick % 2 === 0 ? '#0d9488' : '#15803d'
      vctx.fillRect(0, 0, vc.width, vc.height)
      vctx.fillStyle = '#facc15'
      const bx = (tick * 17) % (vc.width - 40)
      vctx.fillRect(bx, 16, 40, vc.height - 32)
      vctx.fillStyle = '#dc2626'
      vctx.fillRect(20, 60, vc.width - 40, 44)
    }
    drawVid()
    const vTimer = setInterval(drawVid, 40)
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = vc.captureStream(25)
    await video.play()
    globalThis.realm.signs.set(id, { video })
    const vidFrame = await captureState(250)
    clearInterval(vTimer)
    video.pause()
    for (const tr of video.srcObject.getTracks()) tr.stop()

    // State 4: null (reverts to clean blank matte panel).
    globalThis.realm.signs.set(id, null)
    const noneFrame = await captureState(100)

    // Verify corners again by restoring magenta after swaps.
    globalThis.realm.signs.set(id, { image: globalThis.__adTest.magentaUrl })
    const magAfter = await captureState(100)
    const cornersAfter = globalThis.__adTest.detectMagentaCorners(magAfter)?.corners ?? null

    const editsAfter = e.world.editCount

    const compare = (a, b) => {
      let inSum = 0, inN = 0, outSum = 0, outN = 0, outChanged = 0
      const { w, h } = a
      for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
          const sd = signedDist(x + 0.5, y + 0.5)
          const p = (y * w + x) * 4
          const diff = (Math.abs(a.data[p] - b.data[p]) + Math.abs(a.data[p + 1] - b.data[p + 1]) + Math.abs(a.data[p + 2] - b.data[p + 2])) / 3
          if (sd >= 6) { inSum += diff; inN++ }
          else if (sd <= -10 && sd >= -90) { outSum += diff; outN++; if (diff > 8) outChanged++ }
        }
      }
      return { inMean: inSum / Math.max(1, inN), outMean: outSum / Math.max(1, outN), outChangedPct: (100 * outChanged) / Math.max(1, outN) }
    }

    // Blank panel check: interior must be clean uniform matte panel (non-black, low variance).
    let blankSum = 0, blankSum2 = 0, blankN = 0
    for (let y = 0; y < noneFrame.h; y += 2) {
      for (let x = 0; x < noneFrame.w; x += 2) {
        if (signedDist(x + 0.5, y + 0.5) < 8) continue
        const p = (y * noneFrame.w + x) * 4
        const luma = 0.299 * noneFrame.data[p] + 0.587 * noneFrame.data[p + 1] + 0.114 * noneFrame.data[p + 2]
        blankSum += luma; blankSum2 += luma * luma; blankN++
      }
    }
    const blankMean = blankSum / Math.max(1, blankN)
    const blankStd = Math.sqrt(Math.max(0, blankSum2 / Math.max(1, blankN) - blankMean * blankMean))

    return {
      editsBefore,
      editsAfter,
      cornersBefore,
      cornersAfter,
      imgToText: compare(imgFrame, textFrame),
      textToVid: compare(textFrame, vidFrame),
      vidToNone: compare(vidFrame, noneFrame),
      imgToNone: compare(imgFrame, noneFrame),
      blankMean,
      blankStd,
    }
  }, { id: swapTarget.id, shot: { ...swapShot, centre: city(swapShot.centre) }, fovDeg, pred: swapPredicted })

  check(swapResult.editsBefore === swapResult.editsAfter, `swapping content rebuilt zero city edits (${swapResult.editsBefore} -> ${swapResult.editsAfter})`)
  const cornerDrift = (swapResult.cornersBefore && swapResult.cornersAfter)
    ? matchCornerError(swapResult.cornersBefore, swapResult.cornersAfter)
    : Infinity
  if (cornerDrift > 0.75) {
    console.log(`    diag swap corners: before=${JSON.stringify(swapResult.cornersBefore?.map(p => p.map(v => +v.toFixed(1))))} after=${JSON.stringify(swapResult.cornersAfter?.map(p => p.map(v => +v.toFixed(1))))}`)
  }
  check(cornerDrift <= 0.75, `corners did not move across swaps (drift ${cornerDrift.toFixed(2)} px)`)
  for (const [label, c] of [
    ['image -> words', swapResult.imgToText],
    ['words -> video', swapResult.textToVid],
    ['video -> none', swapResult.vidToNone],
    ['image -> none', swapResult.imgToNone],
  ]) {
    check(
      c.inMean > 12 && c.outMean < 1.0 && c.outChangedPct < 0.5,
      `swap ${label}: inside mean diff ${c.inMean.toFixed(1)} (>12), outside mean ${c.outMean.toFixed(2)} (<1.0, ${c.outChangedPct.toFixed(2)}% >8)`,
    )
  }
  check(
    swapResult.blankMean > 75 && swapResult.blankStd < 12,
    `null content shows clean blank panel (luma ${swapResult.blankMean.toFixed(1)}, std ${swapResult.blankStd.toFixed(1)})`,
  )

  // ── 4. Breaking: carving a hole in the cabinet backing leaves a hole in the picture ──
  console.log('4. Frame breaking leaves a hole in the picture')
  const breakTarget = PLACEMENTS[1]
  const breakShot = cameraLookingAt(breakTarget.face, 10.5, 0, 0)
  const breakRes = await page.evaluate(async ({ id, centreM, shot, fovDeg }) => {
    const e = globalThis.engine
    Object.assign(e.pose, { x: shot.centre[0], y: shot.centre[1], z: shot.centre[2], yaw: shot.heading, pitch: shot.pitch })
    delete e.pose.tilt
    e.fov = fovDeg
    globalThis.realm.signs.set(id, { image: globalThis.__adTest.magentaUrl })
    await globalThis.__adTest.waitFrames(6)
    const before = globalThis.engine.placements.standing(id)
    const imgBefore = await globalThis.__adTest.captureRgba()

    // Carve a radius-10 cell hole through the middle of the cabinet backing using the engine's edit API.
    const cx = Math.round(centreM[0] * 10), cy = Math.round(centreM[1] * 10), cz = Math.round(centreM[2] * 10)
    const prevSeq = e.world.editCount
    e.set([cx, cy, cz], 10, 0)
    const deadline = performance.now() + 8000
    while (e.world.editCount <= prevSeq && performance.now() < deadline) await new Promise((res) => setTimeout(res, 25))
    // Wait for the carved backing to rebuild, then sample centre pixel area.
    e.placements.refreshMasks(id)
    await globalThis.__adTest.waitFrames(8)
    const after = e.placements.standing(id)
    const imgAfter = await globalThis.__adTest.captureRgba()
    const mx = imgBefore.w >> 1, my = imgBefore.h >> 1
    let centerDiff = 0, n = 0
    for (let dy = -20; dy <= 20; dy += 2) {
      for (let dx = -20; dx <= 20; dx += 2) {
        const p = ((my + dy) * imgBefore.w + (mx + dx)) * 4
        centerDiff += (Math.abs(imgBefore.data[p] - imgAfter.data[p]) + Math.abs(imgBefore.data[p + 1] - imgAfter.data[p + 1]) + Math.abs(imgBefore.data[p + 2] - imgAfter.data[p + 2])) / 3
        n++
      }
    }
    return { before, after, centerDiff: centerDiff / Math.max(1, n) }
  }, { id: breakTarget.id, centreM: city(breakTarget.face.centre), shot: { ...breakShot, centre: city(breakShot.centre) }, fovDeg })
  check(
    breakRes.before.whole && !breakRes.after.whole && breakRes.centerDiff > 20,
    `carved backing punched hole in picture (${breakRes.before.tiles} -> ${breakRes.after.tiles}, center RGB diff ${breakRes.centerDiff.toFixed(1)})`,
  )

  // ── 5. Shop names, where the build has them ──
  const namesFile = join(distDir, 'sf/names/names.json')
  if (existsSync(namesFile)) {
    console.log("5. The build's shop names")
    const { names } = JSON.parse(readFileSync(namesFile, 'utf8'))
    const live = await page.evaluate(() => ({ names: globalThis.engine.placements.stats().names, signs: globalThis.realm.signs.list().map((s) => s.id) }))
    check(live.names === names.length && live.names > 0, `${live.names} of ${names.length} names hang without a switch`)
    check(!names.some((n) => live.signs.includes(n.id)), 'no name is among the signs that can be swapped')
    const largest = names.filter((n) => !n.cut).sort((a, b) => b.face.size[0] * b.face.size[1] - a.face.size[0] * a.face.size[1]).slice(0, 4)
    for (const n of largest) {
      const shot = cameraLookingAt(n.face, 6, 0, 0)
      const [bl, , tr, tl] = placementCornersMetres(n.face)
      const [nu, nv] = [96, Math.max(12, Math.round((96 * n.face.size[1]) / n.face.size[0]))]
      const at = []
      for (let v = 0; v < nv; v++) for (let u = 0; u < nu; u++) {
        at.push(projectPoint(shot, [0, 1, 2].map((a) => tl[a] + ((u + 0.5) / nu) * (tr[a] - tl[a]) + ((v + 0.5) / nv) * (bl[a] - tl[a]))).slice(0, 2))
      }
      const like = await page.evaluate(async ({ id, picture, shot, fovDeg, at, nu, nv }) => {
        const e = globalThis.engine
        Object.assign(e.pose, { x: shot.centre[0], y: shot.centre[1], z: shot.centre[2], yaw: shot.heading, pitch: shot.pitch })
        delete e.pose.tilt
        e.fov = fovDeg
        const deadline = performance.now() + 4000
        while (!e.placements.ready(id) && performance.now() < deadline) await globalThis.__adTest.waitFrames(1)
        await globalThis.__adTest.settled()
        const frame = await globalThis.__adTest.captureRgba()
        const img = new Image()
        img.src = new URL(`names/${picture}`, location.href).href
        await img.decode()
        const c = document.createElement('canvas')
        c.width = nu; c.height = nv
        const ctx = c.getContext('2d')
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, nu, nv)
        const want = ctx.getImageData(0, 0, nu, nv).data
        const luma = (d, p) => 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]
        const a = [], b = []
        at.forEach(([x, y], i) => {
          if (!(x > 2 && y > 2 && x < frame.w - 3 && y < frame.h - 3)) return
          let sum = 0
          for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) sum += luma(frame.data, ((Math.floor(y) + j) * frame.w + Math.floor(x) + k) * 4)
          a.push(sum / 9); b.push(luma(want, i * 4))
        })
        const mean = (q) => q.reduce((s, v) => s + v, 0) / Math.max(1, q.length)
        const ma = mean(a), mb = mean(b)
        let ab = 0, aa = 0, bb = 0
        for (let i = 0; i < a.length; i++) { ab += (a[i] - ma) * (b[i] - mb); aa += (a[i] - ma) ** 2; bb += (b[i] - mb) ** 2 }
        return ab / Math.sqrt(Math.max(aa * bb, 1e-9))
      }, { id: n.id, picture: n.picture, shot: { ...shot, centre: city(shot.centre) }, fovDeg, at, nu, nv })
      check(like > 0.6, `${n.id}: the game shows its picture where the list puts it (${like.toFixed(2)} > 0.6)`)
    }
  }

  check(pageErrors.length === 0, `no page errors${pageErrors.length ? ` (${pageErrors.join('; ')})` : ''}`)
  await context.close()
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
  console.log(`\nplacements: worst nominal corner err = ${worstNominalErr.toFixed(2)} px, +2 deg neg = ${negRes.err.toFixed(2)} px, elapsed = ${elapsed} s`)
  check(Number(elapsed) < 60, `completed within 60 s budget (${elapsed} s)`)
} finally {
  await browser.close()
  site.stop()
  back()
}

if (failures.length) {
  console.error(`FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('placements: all passed')
