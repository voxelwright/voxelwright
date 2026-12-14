// The far handover is a cross-fade, not a line and not a checker (#1657). Seen from 110 m up over Columbus Ave, the
// cells give way to the far model's faces 450 to 550 m off (HANDOVER `ditherReach`, march/wgsl-lib.ts): each pixel of
// the band takes the cells in some frames and the faces in others, by a threshold that turns on each frame of TAA's
// cycle, and TAA's history blends the two. #1616 tried that band with the threshold held still and every block in it
// was a checker TAA could not hide; it went back to a ±10 m band. This opens the SF page three times at the same view:
// as it ships, with the threshold held still (`?farnoise=still`, the checker this must not show) and with a hard line
// (`?farnoise=hard`), and asks:
//
//   - checker: in the band, the 2 x 2 checker energy over the hard line's is at most half of what the still
//     threshold adds (the still one must add a third or more, or the check cannot see a checker);
//   - it turns: with TAA's history dropped before each shot, a tenth or more of the band's pixels change from one frame
//     to the next (a threshold that stopped turning leaves them alone, and TAA cannot blend what does not change);
//   - it settles: between two settled frames the band's pixels move by at most 2% of full scale on average (about
//     where a flicker starts to show). Each new frame nudges TAA's blend of the two sides, so a cross-fade keeps a faint
//     grain at rest that a hard line has not: 0.4 to 3.2% of the band's pixels move by more than 5% between frames;
//   - GPU: the view takes at most one 60 Hz frame (16.7 ms, what the med preset aims at, `engine.gpuPassMs` from
//     timestamp-query, 300 frames) and the band costs at most 0.75 ms over the hard line (two page loads of one build
//     differ by up to 0.3 ms; the elevated-view overhead the issue cites was 0.7 to 1.5 ms).
//
// Measured on the Steam Deck (Z1 Extreme, med, 1280 x 800, #1657): checker excess 0.26 to 0.35 of the still one's (main's
// ±10 m band 0.25); the band's pixels change 30 to 45% frame to frame with TAA dropped; 13.6 to 13.8 ms, 0.36 to
// 0.42 ms over the hard line (paired over two rounds of 300 frames, 0.03 to 0.11 ms over main's ±10 m band).
//
//   node test/far-handover.mjs [--dist DIR | --staged DIR] [--out test/out/far-handover]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, here, shotBuffer, start, still } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const out = arg('out', join(here, 'test/out/far-handover'))
mkdirSync(out, { recursive: true })
// 110 m over Columbus Ave by Vallejo St, looking south-east over Russian Hill to downtown: the 500 m reach crosses the
// blocks in the middle of the frame (rows 420 to 580 of 800).
const VIEW = { x: 51646.66, z: 66402.26, up: 110, yaw: 2.098, pitch: -0.21 }
const SIZE = [1280, 800]
const FRAME_MS = 1000 / 60

const { page: open, check, failures, finish } = await start()
let site = null
try {
  let dist = arg('dist', null)
  if (!dist) {
    dist = join(out, 'dist')
    const staged = arg('staged', null)
    const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', dist, ...(staged ? ['--staged', staged] : [])], { cwd: here, encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`the SF site was not built: ${(built.stdout + built.stderr).trim().split('\n').at(-1)}`)
  }
  if (!existsSync(join(dist, 'sf', 'index.html'))) throw new Error(`no SF page in ${dist}`)
  site = await plain(resolve(dist), '127.0.0.1', 0)

  /** One page at the view: its settled frames, frames with TAA's history dropped, and the GPU's time. */
  const look = async (name, query, { raw = false } = {}) => {
    const page = await open({ size: SIZE, dpr: 1 })
    try {
      await page.goto(`${site.url}/sf/index.html?quality=med&people=0&cars=0&intro=0&fly=0&sound=0&${query}`)
      await page.waitForFunction(() => {
        const e = globalThis.engine
        return e?.far?.whole && e.far.listing && e.pipelines?.loaderDismissed && e.homecoming?.landed
      }, null, { timeout: 300_000 })
      await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #realm, #boards { display: none }' })
      const place = () => page.evaluate((v) => {
        const e = globalThis.engine
        if (e.me?.on) e.me.walk(false)
        e.off.add('people')
        e.hour = 13
        Object.assign(e.pose, { x: v.x, y: e.ground(v.x, v.z) + v.up, z: v.z, yaw: v.yaw, pitch: v.pitch })
        return { reach: e.far.reach, mode: e.upscaler?.mode ?? null }
      }, VIEW)
      await page.waitForTimeout(2000)
      await place()
      await page.waitForTimeout(2500)
      await still(page, { limit: 120_000 })
      const told = await place()   // the ground under the eye is made now
      await page.waitForTimeout(3000)
      const gpu = await page.evaluate(async () => {
        const e = globalThis.engine
        let n = 0, total = 0
        for (let i = 0; i < 330; i++) {
          await new Promise((r) => requestAnimationFrame(r))
          const p = e.gpuPassMs
          if (i < 30 || !p?.supported) continue
          n++; total += p.totalGpuMs
        }
        return n ? total / n : NaN
      })
      const shot = async (file) => { const b = await shotBuffer(page); writeFileSync(join(out, `${name}-${file}.png`), b); return b }
      const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const settled = [await shot('settled'), await frame().then(() => shot('settled-again'))]
      const dropped = []
      if (raw) for (let i = 0; i < 4; i++) { await page.evaluate(async () => {
        // A frame between each shot, so two shots never catch the same frame on a loaded machine.
        await new Promise((r) => requestAnimationFrame(r))
        globalThis.engine.taa.reset()
        await new Promise((r) => requestAnimationFrame(r))
      }); dropped.push(await shot(`dropped-${i}`)) }
      const lumas = await Promise.all([...settled, ...dropped].map((png) => page.evaluate(async (b64) => {
        const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
        const paper = new OffscreenCanvas(picture.width, picture.height).getContext('2d')
        paper.drawImage(picture, 0, 0)
        const d = paper.getImageData(0, 0, picture.width, picture.height).data, y = new Uint8Array(d.length / 4)
        for (let i = 0; i < y.length; i++) y[i] = Math.round((d[4 * i] + d[4 * i + 1] + d[4 * i + 2]) / 3)
        let text = ''
        for (let i = 0; i < y.length; i += 0x8000) text += String.fromCharCode(...y.subarray(i, i + 0x8000))
        return btoa(text)
      }, png.toString('base64'))))
      const luma = lumas.map((b64) => new Uint8Array(Buffer.from(b64, 'base64')))
      console.log(`  ${name}: reach ${told.reach} m, upscaler ${told.mode}, GPU ${gpu.toFixed(2)} ms`)
      return { gpu, told, settled: luma.slice(0, 2), dropped: luma.slice(2) }
    } finally {
      await page.context().close()
    }
  }

  // A page that crashes (the Deck's renderer, out of memory with the swap full) is loaded once more; anything else fails.
  const lookAgain = async (...a) => {
    try { return await look(...a) } catch (e) {
      if (!/crashed/i.test(String(e?.message))) throw e
      console.log(`  ${a[0]}: the page crashed (${String(e.message).split('\n')[0]}), loading it once more`)
      return look(...a)
    }
  }
  const ships = await lookAgain('ships', '', { raw: true })
  const held = await lookAgain('still', 'farnoise=still')
  const hard = await lookAgain('hard', 'farnoise=hard')

  const [W, H] = SIZE
  // The band: where the still threshold's frame differs from the hard line's, grown by three pixels.
  let band = new Uint8Array(W * H)
  for (let i = 0; i < band.length; i++) band[i] = Math.abs(held.settled[0][i] - hard.settled[0][i]) > 15 ? 1 : 0
  for (let r = 0; r < 3; r++) {
    const grown = band.slice()
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x
      if (band[i - 1] || band[i + 1] || band[i - W] || band[i + W]) grown[i] = 1
    }
    band = grown
  }
  const inBand = band.reduce((a, b) => a + b, 0)
  /** The mean 2 x 2 checker response, |a - b - c + d| of four neighbours, over the band (0 to 255). */
  const checker = (y) => {
    let sum = 0, n = 0
    for (let r = 0; r < H - 1; r++) for (let x = 0; x < W - 1; x++) {
      const i = r * W + x
      if (!band[i]) continue
      sum += Math.abs(y[i] - y[i + 1] - y[i + W] + y[i + W + 1]); n++
    }
    return sum / Math.max(n, 1)
  }
  /** The share of the band's pixels that change by more than 5% of full between two frames. */
  const changed = (a, b) => {
    let n = 0
    for (let i = 0; i < a.length; i++) if (band[i] && Math.abs(a[i] - b[i]) > 13) n++
    return n / Math.max(inBand, 1)
  }
  const cShips = checker(ships.settled[0]), cHeld = checker(held.settled[0]), cHard = checker(hard.settled[0])
  const excess = (cShips - cHard) / Math.max(cHeld - cHard, 1e-6)
  const turns = [0, 1, 2].map((k) => changed(ships.dropped[k], ships.dropped[k + 1]))
  const rest = changed(ships.settled[0], ships.settled[1]), restHard = changed(hard.settled[0], hard.settled[1])
  let moved = 0
  for (let i = 0; i < band.length; i++) if (band[i]) moved += Math.abs(ships.settled[0][i] - ships.settled[1][i])
  moved /= Math.max(inBand, 1) * 255

  check(ships.told.reach === 500 && ships.told.mode === 'tsr', `the far model takes over at ${ships.told.reach} m and TAA (TSR) runs (${ships.told.mode})`)
  check(inBand > 20_000, `the band covers ${inBand} pixels of the frame (else this view does not see the handover)`)
  check(cHeld >= cHard * 1.33, `held still, the band is a checker: ${cHeld.toFixed(2)} against the hard line's ${cHard.toFixed(2)} (the check can see one)`)
  check(excess <= 0.5, `as shipped the band's checker is ${cShips.toFixed(2)}: ${(excess * 100).toFixed(0)}% of what the still threshold adds over the hard line (at most 50%)`)
  check(Math.min(...turns) >= 0.1, `with TAA's history dropped, ${turns.map((t) => `${(t * 100).toFixed(0)}%`).join(', ')} of the band's pixels change frame to frame (the threshold turns; at least 10%)`)
  check(moved <= 0.02, `settled, the band's pixels move ${(moved * 100).toFixed(2)}% of full scale frame to frame (at most 2%); ${(rest * 100).toFixed(1)}% of them by more than 5% (the hard line's ${(restHard * 100).toFixed(1)}%)`)
  check(ships.gpu <= FRAME_MS, `from 110 m up the frame takes ${ships.gpu.toFixed(2)} ms of GPU (at most ${FRAME_MS.toFixed(1)} ms, one 60 Hz frame)`)
  check(ships.gpu - hard.gpu <= 0.75, `the band costs ${(ships.gpu - hard.gpu).toFixed(2)} ms over a hard line (${hard.gpu.toFixed(2)} ms; at most 0.75 ms)`)
} catch (e) {
  failures.push(String(e?.stack ?? e))
} finally {
  site?.close?.()
}
await finish('far-handover')
