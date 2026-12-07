// The podium loader's film (#710, page/loading.html `podium`): the Car Podium (#717, podium/build.mjs, the stage of
// studio.voxelwright.world) filmed by the engine itself. The newest Richter K3 on it, in its factory black, under the
// Heat Neon rig (`nfs-neon`), the camera gliding between the podium's own camera presets (workbench-vehicle.ts), cut
// into one loop that plays while the realm loads. Nothing of the stage is made here: the page, the rig, the floor and
// the car are the podium build's.
//
// Each move is flown a frame at a time (set the eye, let the picture settle, take it), so the film is as smooth as the
// moves are, whatever the machine's frame rate. Every frame is drawn at twice the film's size and shrunk (supersampled),
// so the car's edges are smooth. ffmpeg cuts the moves together with fades through black and a light flash, the last
// fading into the first, so that it loops without a seam however long the realm takes.
//
//   node sf/loading-podium.mjs --podium DIR [--only wide|upright] [--keep DIR] [--from DIR] [--peek DIR] [--crf 30]
//
// DIR is a built Car Podium: `node podium/build.mjs --car <K3 bake> --out DIR`, or the published one,
// `gh release download studio-<commit> -p podium.tar.gz` unpacked. Writes, for the wide frame (1280 x 720) and the
// upright one (720 x 1280): sf/loaders/podium-<frame>.mp4 (H.264, 24 frames a second), its poster (its first frame,
// sf/loaders/podium-<frame>-poster.webp), one still of each move (sf/loaders/podium-<frame>-<n>.webp, what is shown
// without motion), and sf/loaders/podium.json listing them with the podium build they were taken from. `--keep DIR`
// keeps the frames taken; `--from DIR` cuts them again without filming; `--peek DIR` takes the start, middle and end of each move (and
// each preset, `--presets`) into DIR and nothing else, to look at before filming. sf/build.mjs writes each beside the
// page under a name of its bytes. Needs ffmpeg with libx264 and libwebp. Run it again when the K3 or the podium changes.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from '../test/kit.mjs'
import { plain } from '../player/serve.mjs'

const podium = arg('podium', null) && resolve(arg('podium', null))
const from = arg('from', null), peek = arg('peek', null), keep = arg('keep', null)
if (!from && !(podium && existsSync(join(podium, 'build.json')))) {
  console.error('Pass --podium DIR, a built Car Podium (node podium/build.mjs --car <K3 bake> --out DIR, or the published studio-<commit> release unpacked).')
  process.exit(2)
}
const ffmpeg = (args) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr}`) }
const FPS = 24, SECONDS = 4.5, FADE = 0.75, SUPER = 2
const out = join(here, 'sf/loaders')
mkdirSync(out, { recursive: true })

/**
 * The moves, each a glide from one of the podium's camera presets to another (the same path its camera keys take,
 * podium-camera.ts `shotTransition`: round the car, its aim and lens travelling with it), over a part of that glide
 * (`span`, from 0 to 1) so that it is slow. `ap` is the aperture (how shallow the focus: the close shots shallow).
 */
const MOVES = [
  { name: 'reveal', a: 'three-quarter', b: 'close', span: [0, 1], ap: 3, whole: true },
  { name: 'nose', a: 'close-front', b: 'close', span: [0, 0.8], ap: 6, upright: { span: [0, 0.35] } },
  { name: 'wheel', a: 'close-wheel', b: 'close-side', span: [0, 0.5], ap: 8, upright: { span: [0, 0.14], near: 0.55 } },
  { name: 'rear', a: 'close-rear', b: 'rear', span: [0.05, 0.75], ap: 5, whole: true },
  { name: 'crane', a: 'three-quarter', b: 'three-quarter-high', span: [0, 0.6], ap: 2, whole: true },
]
/**
 * The moves as one framing films them. A phone's upright frame is a third as wide as the desk's, so the presets (framed
 * for a wide window) cut the car off: there a move showing the whole car (`whole`) backs the eye off along its line until
 * the car's box fits inside the frame (`FIT`, its share of the frame's width and height), and the wheel stays a close-up of
 * the wheel (`near`, the share of the preset's distance) instead of panning out to half a car. The wide film keeps the presets as they are.
 */
const FIT = 0.95
const framed = (move, frame) => (frame === 'upright' ? { ...move, ...move.upright, fit: move.whole ? FIT : 0 } : { ...move, fit: 0 })
/** How each cut goes: through black (a dissolve between two angles of one car is a double exposure), or a flash of light. The last goes back to the first. */
const CUTS = ['fadeblack', 'fadeblack', 'fadewhite', 'fadeblack', 'fadeblack']

/** Opens the podium at `size` (drawn SUPER times larger) with its K3 in black under Heat Neon, its controls hidden. */
const open = async (browser, url, size) => {
  const page = await browser.newPage({ viewport: { width: size[0] * SUPER, height: size[1] * SUPER } })
  page.on('pageerror', (e) => console.error(`  page: ${e.message}`))
  await page.goto(`${url}/index.html?model=car%2Fsuv.json&sound=0`)
  await page.waitForFunction(() => !document.getElementById('podium-load') && globalThis.engine?.workbench?.status?.().asset, null, { timeout: 300_000 })
  await page.evaluate(async () => {
    const e = globalThis.engine, wb = e.workbench
    for (const el of document.querySelectorAll('#podium-panel')) el.hidden = true
    await wb.setVariant('black')
    await wb.setLighting({ preset: 'nfs-neon' })
    e.upscaler.preset = 'native'
    dispatchEvent(new Event('resize'))
  })
  await page.addStyleTag({ content: 'body > :not(canvas) { display: none !important; }' })
  await frames(page, 60)
  const state = await page.evaluate(() => { const wb = globalThis.engine.workbench; return { light: wb.getLighting().preset, variant: wb.status().variant, presets: wb.presets().map((p) => p.name) } })
  if (state.light !== 'nfs-neon') throw new Error(`the podium is lit by ${state.light}, not Heat Neon`)
  for (const m of MOVES) for (const p of [m.a, m.b]) if (!state.presets.includes(p)) throw new Error(`the podium has no camera preset "${p}" (it has ${state.presets.join(', ')})`)
  return page
}

/** Puts the eye at `t` (0 to 1) of a move's span along the glide between its two presets, focused on what it looks at. */
const fly = (page, move, t) => page.evaluate(({ move, t }) => {
  const e = globalThis.engine, wb = e.workbench, origin = wb.status().asset.origin, list = wb.presets()
  const shot = (name) => {
    const p = list.find((q) => q.name === name), [x, y, z] = p.offset
    return { aim: [0, 1, 2].map((i) => (origin[i] + p.lookOffset[i]) / 10), radius: Math.hypot(x, y, z) / 10, yaw: Math.atan2(-x, z), pitch: Math.atan2(-y, Math.hypot(x, z)), fov: p.fov ?? 45 }
  }
  const a = shot(move.a), b = shot(move.b), mix = (p, q, u) => p + (q - p) * u
  const s = mix(move.span[0], move.span[1], Math.max(0, Math.min(1, t))), u = s * s * (3 - 2 * s)
  const turn = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw))
  const r0 = mix(a.radius, b.radius, u), h = a.yaw + turn * u, v = mix(a.pitch, b.pitch, u), aim = [0, 1, 2].map((i) => mix(a.aim[i], b.aim[i], u))
  const place = (r) => Object.assign(e.pose, { x: aim[0] - r * Math.sin(h) * Math.cos(v), y: aim[1] - r * Math.sin(v), z: aim[2] + r * Math.cos(h) * Math.cos(v), yaw: h, pitch: v })
  e.fov = mix(a.fov, b.fov, u)
  // Backed off until the car's box (its length along the front preset's line, its width across it) is inside the frame.
  let r = r0 * (move.near ?? 1)
  place(r)
  if (move.fit) {
    const front = list.find((q) => q.name === 'front').offset, n = Math.hypot(front[0], front[2]), f = [front[0] / n, front[2] / n]
    const box = wb.status().asset.boundsM.map((m) => m * 10), len = Math.max(box[0], box[2]), wide = Math.min(box[0], box[2])
    const corners = [-1, 1].flatMap((i) => [-1, 1].flatMap((j) => [-1, 1].map((k) => [origin[0] + f[0] * len / 2 * i - f[1] * wide / 2 * j, origin[1] + box[1] / 2 * k, origin[2] + f[1] * len / 2 * i + f[0] * wide / 2 * j])))
    const inside = () => corners.every((c) => { const s = e.project(c); return s && Math.abs(s[0] / innerWidth - 0.5) <= move.fit / 2 && Math.abs(s[1] / innerHeight - 0.5) <= move.fit / 2 })
    for (let k = 0; k < 80 && !inside(); k++) place(r *= 1.03)
  }
  e.pillars?.setDof?.({ enabled: true, focusDepth: r * 10, aperture: move.ap, focusRange: Math.max(6, r * 6), anamorphicRatio: 1.4, bokehBoost: 2 })
}, { move, t })
const frames = (page, n) => page.evaluate((n) => new Promise((done) => { let left = n; const step = () => (--left > 0 ? requestAnimationFrame(step) : done()); requestAnimationFrame(step) }), n)
const shrink = (size) => `scale=${size[0]}:${size[1]}:flags=lanczos`

/** Films one framing's moves into `dir/<move>/<frame>.png`, a frame at a time. */
const film = async (browser, url, frame, size, dir) => {
  const page = await open(browser, url, size)
  if (peek) {
    const names = has('presets') ? await page.evaluate(() => globalThis.engine.workbench.presets().map((p) => p.name)) : []
    for (const name of names) {
      await fly(page, { a: name, b: name, span: [0, 0], ap: 4 }, 0); await frames(page, 40)
      const raw = join(peek, `${frame}-preset-${name}.raw.png`); await page.screenshot({ path: raw })
      ffmpeg(['-i', raw, '-vf', shrink(size), join(peek, `${frame}-preset-${name}.png`)]); rmSync(raw)
    }
    for (const [i, move] of MOVES.map((m) => framed(m, frame)).entries()) {
      for (const t of [0, 0.5, 1]) {
        await fly(page, move, t); await frames(page, 40)
        const name = `${frame}-${i}-${move.name}-${t * 10}`, raw = join(peek, `${name}.raw.png`); await page.screenshot({ path: raw })
        ffmpeg(['-i', raw, '-vf', shrink(size), join(peek, `${name}.png`)]); rmSync(raw)
      }
    }
    await page.close()
    return
  }
  for (const [i, move] of MOVES.map((m) => framed(m, frame)).entries()) {
    // The first move is a fade longer at its start: that closes the loop (the last dissolve is into it).
    const lead = i === 0 ? FADE : 0, count = Math.round((SECONDS + lead) * FPS), shots = join(dir, `${i}`)
    mkdirSync(shots, { recursive: true })
    await fly(page, move, -lead / SECONDS); await frames(page, 30)
    for (let k = 0; k < count; k++) {
      await fly(page, move, (k - lead * FPS) / (SECONDS * FPS - 1))
      await frames(page, 4)
      await page.screenshot({ path: join(shots, `${String(k).padStart(4, '0')}.png`) })
    }
    console.log(`  ${frame} ${move.name}: ${count} frames`)
  }
  await page.close()
}

/** Cuts one framing's moves together into its looping film, its poster (the film's first frame) and a still of each move. */
const cut = (frame, size, dir) => {
  // Each move a clip (shrunk to the film's size), then cut together: [first after its lead] → ... → last → [first's lead].
  const inputs = MOVES.flatMap((_, i) => ['-framerate', String(FPS), '-i', join(dir, `${i}`, '%04d.png')])
  const chain = MOVES.map((_, i) => `[${i}:v]${shrink(size)},setsar=1[m${i}]`)
  chain.push(`[m0]split[a0][b0]`, `[a0]trim=start=${FADE},setpts=PTS-STARTPTS[s0]`, `[b0]trim=end=${FADE},setpts=PTS-STARTPTS[tail]`)
  const across = (kind) => (kind === 'fadewhite' ? 0.5 : FADE)
  let last = 's0', length = SECONDS
  for (let i = 1; i < MOVES.length; i++) {
    chain.push(`[${last}][m${i}]xfade=transition=${CUTS[i - 1]}:duration=${across(CUTS[i - 1])}:offset=${length - across(CUTS[i - 1])}[x${i}]`)
    length += SECONDS - across(CUTS[i - 1])
    last = `x${i}`
  }
  // (Tagged BT.709, as browsers take a film of this size, so that the poster and the film are one colour.)
  // Encode the looping video at 540p (960x540 / 540x960) with aq-mode 3 so dark neon gradients stay crisp at ~380-450 KB (#840).
  const filmSize = frame === 'upright' ? [540, 960] : [960, 540]
  chain.push(`[${last}][tail]xfade=transition=${CUTS[MOVES.length - 1]}:duration=${FADE}:offset=${length - FADE}[loop]`, `[loop]scale=${filmSize[0]}:${filmSize[1]}:flags=lanczos,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]`)
  const filmFile = `podium-${frame}.mp4`, poster = `podium-${frame}-poster.webp`
  ffmpeg([...inputs, '-filter_complex', chain.join(';'), '-map', '[v]', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'veryslow', '-crf', arg('crf', '35'), '-aq-mode', '3', '-g', String(FPS * 3), '-bf', '3', '-refs', '5', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-movflags', '+faststart', '-an', join(out, filmFile)])
  ffmpeg(['-i', join(out, filmFile), '-frames:v', '1', '-c:v', 'libwebp', '-quality', '80', '-compression_level', '6', join(out, poster)])
  // A still of each move, from its middle, for a visitor who wants no motion or saves data.
  const stills = MOVES.map((_, i) => {
    const file = `podium-${frame}-${i}.webp`, lead = i === 0 ? FADE : 0
    ffmpeg(['-i', join(dir, `${i}`, `${String(Math.round(lead * FPS + SECONDS * FPS * 0.5)).padStart(4, '0')}.png`), '-vf', shrink(size), '-c:v', 'libwebp', '-quality', '74', '-compression_level', '6', join(out, file)])
    return file
  })
  const kb = (f) => Math.round(statSync(join(out, f)).size / 1024)
  console.log(`  ${frame}: ${Math.round(length * 100) / 100} s, film ${kb(filmFile)} KB, poster ${kb(poster)} KB, stills ${stills.map(kb).join(' ')} KB`)
  return { film: filmFile, poster, stills, size, seconds: Math.round(length * 100) / 100 }
}

// Filmed afresh, or (`--from DIR`, a folder `--keep` left) cut again from frames already taken.
if (peek) mkdirSync(peek, { recursive: true })
const site = from ? null : await plain(podium, '127.0.0.1', 0, {}), back = from ? () => {} : await turn(), browser = from ? null : await chromium.launch(CHROME)
const work = from ?? mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'podium-'))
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
  const file = join(here, 'sf/loaders/podium.json'), before = (() => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } })()
  const build = podium ? JSON.parse(readFileSync(join(podium, 'build.json'), 'utf8')) : before.podium
  if (!peek) {
    const { release: _, ...rest } = before
    writeFileSync(file, `${JSON.stringify({ ...rest, podium: { commit: build.commit, car: 'car/suv.json', carName: 'Richter K3', paint: 'black', light: 'nfs-neon' }, moves: MOVES.map((m) => m.name), ...made }, null, 2)}\n`)
  }
} finally {
  await browser?.close()
  back()
  site?.stop()
  if (!from) rmSync(work, { recursive: true, force: true })
}
