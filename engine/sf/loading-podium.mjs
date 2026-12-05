// The podium loader's film (#710, page/loading.html `podium`): the Richter K3 on a turntable in a dark studio, lit by
// magenta and cyan neon, filmed by the engine itself in six slow moves and cut into one loop that plays while the
// realm loads. The studio is built where the city is flat and dark at night (the east end of the Marina Green, looking
// out over the bay): a polished floor of fine cells with a lit ring round the turntable, neon tubes of lamp cells,
// dark walls and the night's fog behind. The car is the release's own K3 (cars/suv.json, its true surfaces and detail atlas),
// in white, the paint that shows the neon best.
//
// Each move is flown a frame at a time (set the eye, let the picture settle three frames, take it), so the film is as
// smooth as the moves are, whatever the machine's frame rate. ffmpeg cuts the six together with fades through black, a
// slide and a light flash, the last fading into the first, so that it loops without a seam however long the realm takes.
//
//   node sf/loading-podium.mjs [--no-build] [--dist dist-sf] [--only wide|upright] [--keep DIR] [--from DIR] [--peek DIR] [--crf 29]
//
// Writes, for the wide frame (1280 x 720) and the upright one (720 x 1280): sf/loaders/podium-<frame>.mp4 (H.264, 24
// frames a second), its poster (its first frame, sf/loaders/podium-<frame>-poster.webp), one still of each move
// (sf/loaders/podium-<frame>-<n>.webp, what is shown without motion), and sf/loaders/podium.json listing them with the
// release they were taken from. `--keep DIR` keeps the frames taken; `--from DIR` cuts them again without filming; `--peek DIR`
// takes one frame from the middle of each move into DIR and nothing else, to look at before filming. sf/build.mjs writes
// each beside the page under a name of its bytes. Needs ffmpeg with libx264 and libwebp. Run it again when the K3 or
// the look of the night changes.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from '../test/kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = join(here, arg('dist', 'dist-sf'))
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const ffmpeg = (args) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr}`) }
const FPS = 24, SECONDS = 5, FADE = 1
const out = join(here, 'sf/loaders')
mkdirSync(out, { recursive: true })
const keep = arg('keep', null)

/**
 * The six moves, none nearer than about five metres (nearer, the car's cells show their steps). Each is a camera round the car, from `a` to `b` over its five seconds, eased at neither end (the
 * dissolves hide where one ends): `ang` degrees round from the car's front towards its left (negative is its right,
 * the side towards the city, so that the bay's dark is behind), `far` metres from what it looks at, `high` metres over
 * the floor, `fov` the wide frame's vertical lens, `at` what it looks at as [along the car from its middle, out to
 * its left, up from the floor] in metres, `ap` the aperture (how shallow the focus). The upright frame keeps each
 * move's width of view and sees more above and below.
 */
const MOVES = [
  { name: 'reveal', a: { ang: -58, far: 7.6, high: 0.95, fov: 30, at: [0.25, 0, 0.62] }, b: { ang: -30, far: 7.2, high: 1.05, fov: 30, at: [0.15, 0, 0.62] }, ap: 6 },
  { name: 'profile', a: { ang: -90, far: 6.4, high: 0.45, fov: 30, at: [1.3, 0, 0.6] }, b: { ang: -90, far: 6.4, high: 0.45, fov: 30, at: [-1.1, 0, 0.6] }, ap: 6 },
  { name: 'orbit', a: { ang: -125, far: 6.2, high: 2.8, fov: 32, at: [0, 0, 0.45] }, b: { ang: -80, far: 6.2, high: 2.9, fov: 32, at: [0, 0, 0.45] }, ap: 5 },
  { name: 'rear', a: { ang: -138, far: 7.0, high: 1.7, fov: 30, at: [-0.2, 0, 0.6] }, b: { ang: -162, far: 6.8, high: 1.55, fov: 30, at: [-0.2, 0, 0.6] }, ap: 6 },
  { name: 'nose', a: { ang: -14, far: 6.6, high: 0.3, fov: 28, at: [0.4, 0, 0.6] }, b: { ang: -22, far: 5.4, high: 0.34, fov: 28, at: [0.4, 0, 0.6] }, ap: 7 },
  { name: 'crane', a: { ang: -12, far: 6.4, high: 1.1, fov: 32, at: [0.2, 0, 0.6] }, b: { ang: -4, far: 6.0, high: 2.6, fov: 32, at: [0.2, 0, 0.55] }, ap: 5 },
]
/** How each cut goes: through black (a dissolve between two angles of one car is a double exposure), a soft wipe, a flash of light. The last goes back to the first. */
const CUTS = ['fadeblack', 'smoothleft', 'fadeblack', 'fadewhite', 'fadeblack', 'fadeblack']

/** The studio, the car and the night, made in the page; the studio's middle in world cells, and the floor's height. */
const STUDIO = { x: 493000, z: 655300, floor: 25 }
const set = async (page) => page.evaluate(async ({ x: CX, z: CZ, floor: Y }) => {
  const e = globalThis.engine, G = 4
  for (const k of ['grass', 'people']) e.off.add(k)
  // No road paint (there is none here, but the lawn's paths are drawn so) and no fog of the city's lights behind.
  e.march.marks(new Int32Array([0x4b52414d, 0, 0]).buffer)
  const b64 = (u16) => { const u8 = new Uint8Array(u16.buffer); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s) }
  // (Polished, 128: it mirrors. The floor is not glass, which the lawn under it would show through.)
  const FLOOR = 7 | 128 | (15 << 8), PLATE = 12 | 128 | (14 << 8), WALL = 7 | (15 << 8), CY = 15 | (140 << 8), MAG = 15 | (220 << 8), WHITE = 15 | (1 << 8)
  // The floor: polished black 26 m square in tiles of 6.4 m, the turntable's steel plate inside a lit ring 3.3 m out.
  const T = 256, N = 5
  let refused = 0
  const floor = (y, inside) => {
    for (let tz = 0; tz < N; tz++) for (let tx = 0; tx < N; tx++) {
      const tile = new Uint16Array(T * T)
      let any = false
      for (let z = 0; z < T; z++) for (let x = 0; x < T; x++) {
        const dx = ((tx - N / 2) * T + x + 0.5) / G / 10, dz = ((tz - N / 2) * T + z + 0.5) / G / 10, r = Math.hypot(dx, dz)
        if (Math.max(Math.abs(dx), Math.abs(dz)) > 13.2 || r < inside) continue
        tile[z * T + x] = inside ? FLOOR : Math.abs(r - 3.3) < 0.035 ? CY : r < 3.27 ? PLATE : FLOOR
        any = true
      }
      if (any && !e.fineEdit(b64(tile), [T, 1, T], [CX + ((tx - N / 2) * T + T / 2) / G, y, CZ + ((tz - N / 2) * T + T / 2) / G], 0, G)) refused++
    }
  }
  floor(Y, 0)
  // Neon: tubes behind and beside the car (sizes in fine cells; the two to its right 10 m out, clear of the moves'
  // paths, where they smeared across an upright frame's foot), and two white strips over it for the bonnet's and the
  // roof's long highlight. Each is a light of its own (main.ts `trackLampEdit`).
  const box = (x, y, z, w, h, d, k) => { if (!e.fineEdit(b64(new Uint16Array(w * h * d).fill(k)), [w, h, d], [x, y, z], 0, G)) refused++ }
  box(CX - 56, Y, CZ - 48, 3, 112, 3, MAG); box(CX + 56, Y, CZ - 48, 3, 112, 3, CY)
  box(CX - 84, Y, CZ - 12, 3, 128, 3, CY); box(CX + 84, Y, CZ - 12, 3, 128, 3, MAG)
  box(CX - 60, Y, CZ + 100, 3, 96, 3, CY); box(CX + 60, Y, CZ + 100, 3, 96, 3, MAG)
  box(CX, Y + 34, CZ - 6, 240, 2, 3, WHITE); box(CX, Y + 34, CZ + 6, 240, 2, 3, WHITE)
  // Matte black walls round the floor, 13 m out and 3.2 m high, so that the park and the city are not behind the car,
  // in lengths of 6.4 m (overlapping at the corners).
  for (const side of [-1, 1]) for (const along of [-128, -64, 0, 64, 128]) {
    box(CX + along, Y, CZ + side * 130, 256, 128, 2, WALL)
    box(CX + side * 130, Y, CZ + along, 2, 128, 256, WALL)
  }
  // The car: the release's K3, white, its middle on the turntable's, its front to the east.
  const rel = (await (await fetch('/sf/current.json')).json()).manifest.replace(/manifest\.json$/, '')
  const r = await (await fetch(`/sf/${rel}cars/suv.json`)).json()
  const pick = r.variants.find((v) => v.name === 'white')
  const n = (s) => s[0] * s[1] * s[2]
  const unrun = (runs, palette, count, polish = []) => {
    const bytes = Uint8Array.from(atob(runs), (c) => c.charCodeAt(0)), cells = new Uint16Array(count)
    let i = 0, at = 0
    const leb = () => { let v = 0, s = 1, b; do { b = bytes[i++]; v += (b & 127) * s; s *= 128 } while (b & 128); return v }
    while (i < bytes.length) { const c = leb(), w = leb(); cells.fill(palette[w] | (polish[w] ? 128 : 0), at, at + c); at += c }
    return cells
  }
  const looks = r.looks.map((l, i) => ({ l, i })).filter(({ l }) => l.per >= 4).map(({ l, i }) => ({ size: l.size, per: l.per, low: l.low, ...(l.surface ? { surface: l.surface } : {}), cells: b64(unrun(l.runs, pick.looks[i], n(l.size), l.roles.map((x) => x === 'paint'))) }))
  const atlas = Uint8Array.from(atob(r.detail.png), (c) => c.charCodeAt(0))
  looks[0].detail = e.falling.detail('suv', await createImageBitmap(new Blob([atlas], { type: 'image/png' }), { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' }))
  for (const t of e.alive.things) e.alive.vanish(t)
  await e.alive.spawn({ name: r.name, cells: Int32Array.from(unrun(r.body.runs, pick.body, n(r.size))), size: r.size, low: [CX - Math.round(r.size[0] / 2), Y + 2, CZ - Math.round(r.size[2] / 2)], controls: 'drive', motor: r.motor, seats: r.seats, eye: r.eye, fine: looks })
  return refused
}, STUDIO)

/** Puts the eye where a move is at `t` (0 to 1) for a frame `aspect` wide to tall. */
const fly = (page, move, t, aspect) => page.evaluate(({ move, t, aspect, floorY }) => {
  const e = globalThis.engine, car = e.alive.things.find((x) => x.alive), w = e.alive.where(car)
  const mix = (p, q) => p + (q - p) * t, { a, b } = move
  const f = w.front, left = [f[2], 0, -f[0]], mid = [w.at[0] / 10, floorY, w.at[2] / 10]
  const at = [0, 1, 2].map((k) => mix(a.at[k], b.at[k])), target = [mid[0] + f[0] * at[0] + left[0] * at[1], floorY + at[2], mid[2] + f[2] * at[0] + left[2] * at[1]]
  const ang = (mix(a.ang, b.ang) * Math.PI) / 180, far = mix(a.far, b.far), high = mix(a.high, b.high)
  const ex = target[0] + (f[0] * Math.cos(ang) + left[0] * Math.sin(ang)) * far, ez = target[2] + (f[2] * Math.cos(ang) + left[2] * Math.sin(ang)) * far, ey = floorY + high
  const flat = Math.hypot(target[0] - ex, target[2] - ez)
  Object.assign(e.pose, { x: ex, y: ey, z: ez, yaw: Math.atan2(target[0] - ex, -(target[2] - ez)), pitch: Math.atan2(target[1] - ey, flat) })
  // The upright frame keeps the wide one's width of view.
  const fov = mix(a.fov, b.fov), half = Math.tan((fov * Math.PI) / 360) * (16 / 9)
  e.fov = aspect >= 1 ? fov : (2 * Math.atan(half / aspect) * 180) / Math.PI
  const focus = Math.hypot(target[0] - ex, target[1] - ey, target[2] - ez)
  e.pillars.setDof({ enabled: true, focusDepth: focus * 10, aperture: move.ap, focusRange: Math.max(4, focus * 1.6), anamorphicRatio: 1.6, bokehBoost: 2.4 })
}, { move, t, aspect, floorY: STUDIO.floor / 10 })
const frames = (page, n) => page.evaluate((n) => new Promise((done) => { let left = n; const step = () => (--left > 0 ? requestAnimationFrame(step) : done()); requestAnimationFrame(step) }), n)

/** Films one framing's six moves into `dir/<move>/<frame>.png`, a frame at a time. */
const film = async (browser, url, frame, size, dir) => {
  const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } })
  page.on('pageerror', (e) => console.error(`  page: ${e.message}`))
  await page.goto(`${url}/sf/index.html?scale=1&hour=1&sound=0&loader=fog`)
  await page.waitForFunction(() => globalThis.engine?.explore && globalThis.engine.seen?.whole > 0, null, { timeout: 300_000 })
  await page.evaluate(() => globalThis.engine.explore.go())
  await page.waitForFunction(() => globalThis.engine.explore.state === 'in', null, { timeout: 120_000 })
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
  // Flying, not walking (the walker would hold the eye), over the studio's ground, at night in the fog.
  await page.evaluate(({ x, z }) => { const e = globalThis.engine; if (e.me?.on) e.me.walk(false); Object.assign(e.pose, { x: x / 10, y: 4, z: z / 10 + 8 }); e.hour = 1; e.realmControls?.sky?.set?.('fog'); e.fog = 1; e.rain = 0 }, STUDIO)
  await page.waitForFunction(() => { const e = globalThis.engine, s = e.world?.stats; return !e.settling && s?.wanted === 0 && s?.stale === 0 && s?.ready > 0 }, null, { timeout: 120_000 }).catch(() => {})
  await page.waitForTimeout(4000)
  const refused = await set(page)
  if (refused) console.log(`  ${frame}: ${refused} of the studio's edits were not taken`)
  await page.waitForFunction(() => { const e = globalThis.engine, t = e.alive.things.find((x) => x.alive); return t && e.alive.where(t) && e.bodies === 0 }, null, { timeout: 30_000 }).catch(() => {})
  const at = await page.evaluate(() => { const e = globalThis.engine, t = e.alive.things.find((x) => x.alive); return t && e.alive.where(t)?.at })
  if (!at || at[1] < STUDIO.floor) throw new Error(`${frame}: the car is not on the turntable (${JSON.stringify(at)})`)
  await page.waitForTimeout(3000)
  for (const [i, move] of MOVES.entries()) {
    if (peek) {
      await fly(page, move, 0.45, size[0] / size[1]); await frames(page, 40)
      await page.screenshot({ path: join(peek, `${frame}-${i}-${move.name}.png`) })
      continue
    }
    // The first move is a second longer at its start: that second closes the loop (the last dissolve is into it).
    const lead = i === 0 ? FADE : 0, count = (SECONDS + lead) * FPS, shots = join(dir, `${i}`)
    mkdirSync(shots, { recursive: true })
    await fly(page, move, -lead / SECONDS, size[0] / size[1]); await frames(page, 30)
    for (let k = 0; k < count; k++) {
      await fly(page, move, (k - lead * FPS) / (SECONDS * FPS - 1), size[0] / size[1])
      await frames(page, 3)
      await page.screenshot({ path: join(shots, `${String(k).padStart(4, '0')}.png`) })
    }
    console.log(`  ${frame} ${move.name}: ${count} frames`)
  }
  await page.close()
}

/** Cuts one framing's moves together into its looping film, its poster (the film's first frame) and a still of each move. */
const cut = (frame, size, dir) => {
  // Each move a clip, then cut together: [first's last five seconds] → ... → sixth → [first's first second].
  const inputs = MOVES.flatMap((_, i) => ['-framerate', String(FPS), '-i', join(dir, `${i}`, '%04d.png')])
  const chain = [`[0:v]split[a0][b0]`, `[a0]trim=start=${FADE},setpts=PTS-STARTPTS[s0]`, `[b0]trim=end=${FADE},setpts=PTS-STARTPTS[tail]`]
  const across = (kind) => (kind === 'fadewhite' ? 0.6 : FADE)
  let last = 's0', length = SECONDS
  for (let i = 1; i < MOVES.length; i++) {
    chain.push(`[${last}][${i}:v]xfade=transition=${CUTS[i - 1]}:duration=${across(CUTS[i - 1])}:offset=${length - across(CUTS[i - 1])}[x${i}]`)
    length += SECONDS - across(CUTS[i - 1])
    last = `x${i}`
  }
  // (Tagged BT.709, as browsers take a film of this size, so that the poster and the film are one colour.)
  chain.push(`[${last}][tail]xfade=transition=${CUTS[MOVES.length - 1]}:duration=${FADE}:offset=${length - FADE}[loop]`, `[loop]vignette=angle=PI/5,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]`)
  const filmFile = `podium-${frame}.mp4`, poster = `podium-${frame}-poster.webp`
  ffmpeg([...inputs, '-filter_complex', chain.join(';'), '-map', '[v]', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slower', '-crf', arg('crf', '29'), '-tune', 'film', '-g', String(FPS * 2), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-movflags', '+faststart', '-an', join(out, filmFile)])
  ffmpeg(['-i', join(out, filmFile), '-frames:v', '1', '-c:v', 'libwebp', '-quality', '80', '-compression_level', '6', join(out, poster)])
  // A still of each move, from its middle, for a visitor who wants no motion or saves data.
  const stills = MOVES.map((_, i) => {
    const file = `podium-${frame}-${i}.webp`, lead = i === 0 ? FADE : 0
    ffmpeg(['-i', join(dir, `${i}`, `${String(lead * FPS + Math.round(SECONDS * FPS * 0.45)).padStart(4, '0')}.png`), '-vf', 'vignette=angle=PI/5', '-c:v', 'libwebp', '-quality', '72', '-compression_level', '6', join(out, file)])
    return file
  })
  const kb = (f) => Math.round(statSync(join(out, f)).size / 1024)
  console.log(`  ${frame}: ${Math.round(length * 100) / 100} s, film ${kb(filmFile)} KB, poster ${kb(poster)} KB, stills ${stills.map(kb).join(' ')} KB`)
  return { film: filmFile, poster, stills, size, seconds: Math.round(length * 100) / 100 }
}

// Filmed afresh, or (`--from DIR`, a folder `--keep` left) cut again from frames already taken.
const from = arg('from', null), peek = arg('peek', null)
if (peek) mkdirSync(peek, { recursive: true })
const site = from ? null : await plain(dist, '127.0.0.1', 0, {}), back = from ? () => {} : await turn(), browser = from ? null : await chromium.launch(CHROME)
const work = from ?? mkdtempSync(join(tmpdir(), 'podium-'))
const made = {}
try {
  for (const [frame, size] of Object.entries({ wide: [1280, 720], upright: [720, 1280] })) {
    if (arg('only', frame) !== frame) continue
    const dir = join(work, frame)
    if (!from) await film(browser, site.url, frame, size, dir)
    if (peek) continue
    made[frame] = cut(frame, size, dir)
    if (keep && !from) { mkdirSync(keep, { recursive: true }); spawnSync('cp', ['-r', dir, keep]) }
  }
  const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const file = join(here, 'sf/loaders/podium.json'), before = (() => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } })()
  if (!peek) writeFileSync(file, `${JSON.stringify({ ...before, release: pointer.release, moves: MOVES.map((m) => m.name), ...made }, null, 2)}\n`)
} finally {
  await browser?.close()
  back()
  site?.stop()
  if (!from) rmSync(work, { recursive: true, force: true })
}
