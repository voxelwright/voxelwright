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
// keeps the frames taken; `--from DIR` cuts them again without filming; `--peek DIR` takes the middle of each move (and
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
  { name: 'reveal', a: 'three-quarter', b: 'close', span: [0, 1], ap: 3 },
  { name: 'nose', a: 'close-front', b: 'close', span: [0, 0.8], ap: 6 },
  { name: 'wheel', a: 'close-wheel', b: 'close-side', span: [0, 0.5], ap: 8 },
  { name: 'rear', a: 'close-rear', b: 'rear', span: [0.05, 0.75], ap: 5 },
  { name: 'crane', a: 'three-quarter', b: 'three-quarter-high', span: [0, 0.6], ap: 2 },
]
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
  const r = mix(a.radius, b.radius, u), h = a.yaw + turn * u, v = mix(a.pitch, b.pitch, u), aim = [0, 1, 2].map((i) => mix(a.aim[i], b.aim[i], u))
  Object.assign(e.pose, { x: aim[0] - r * Math.sin(h) * Math.cos(v), y: aim[1] - r * Math.sin(v), z: aim[2] + r * Math.cos(h) * Math.cos(v), yaw: h, pitch: v })
  e.fov = mix(a.fov, b.fov, u)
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
    for (const [i, move] of MOVES.entries()) {
      await fly(page, move, 0.5); await frames(page, 40)
      const raw = join(peek, `${frame}-${i}-${move.name}.raw.png`); await page.screenshot({ path: raw })
      ffmpeg(['-i', raw, '-vf', shrink(size), join(peek, `${frame}-${i}-${move.name}.png`)]); rmSync(raw)
    }
    await page.close()
    return
  }
  for (const [i, move] of MOVES.entries()) {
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
  chain.push(`[${last}][tail]xfade=transition=${CUTS[MOVES.length - 1]}:duration=${FADE}:offset=${length - FADE}[loop]`, `[loop]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]`)
  const filmFile = `podium-${frame}.mp4`, poster = `podium-${frame}-poster.webp`
  ffmpeg([...inputs, '-filter_complex', chain.join(';'), '-map', '[v]', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slower', '-crf', arg('crf', '30'), '-tune', 'film', '-g', String(FPS * 2), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-movflags', '+faststart', '-an', join(out, filmFile)])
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
