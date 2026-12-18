// Colab only. Replay the CPU eye trace in one served page. The frame clock belongs to the output file.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { plain } from '../../../player/serve.mjs'
import { launch, refuse, watch } from '../colab_draw.mjs'
import { finished, openWorldPage } from '../photograph.mjs'

const { frames, fps } = JSON.parse(readFileSync('route.json'))
const dist = resolve('dist'), seen = watch(dist, JSON.parse(readFileSync('build.json')))
const site = await plain(dist, '127.0.0.1', 0, { fail: seen.fail })
let browser, video
try {
  browser = await launch()
  const shot = { centre: frames[0].slice(0, 3), heading: frames[0][3], pitch: .12, w: 1280, h: 720, f: 680 }
  const { page, pageErrors, httpErrors } = await openWorldPage(browser, site.url, shot, 14, 240000)
  const no = refuse(await page.evaluate(() => {
    const e = globalThis.engine, info = e.gpu.device.adapterInfo
    e.hour = 14
    e.realmControls.sky.set('clear')
    e.rain = e.fog = 0
    return { vendor: info.vendor, architecture: info.architecture, fallback: info.isFallbackAdapter }
  }))
  if (no) throw Error(no)
  await finished(page, 30, 240000, 'walk')
  video = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps),
    '-vcodec', 'mjpeg', '-i', '-', '-c:v', 'libx264', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    'out/walk.mp4'], { stdio: ['pipe', 'ignore', 'inherit'] })
  const done = once(video, 'close')
  for (const frame of frames) {
    const url = await page.evaluate(([x, y, z, yaw]) => {
      const e = globalThis.engine, next = e.march.sun.clock + 1
      Object.assign(e.pose, { x, y, z, yaw, pitch: .12 })
      return new Promise((ok, fail) => {
        const timer = setTimeout(() => { off(); fail(Error('No draw')) }, 15000)
        const off = e.watch(() => {
          if (e.march.sun.clock < next) return
          off()
          clearTimeout(timer)
          if (e.tiles?.tally?.failed || e.far?.stats?.failed) return fail(Error('Tile failure'))
          const canvas = document.querySelector('body > canvas') ?? document.querySelector('canvas')
          queueMicrotask(() => ok(canvas.toDataURL('image/jpeg', .95)))
        })
      })
    }, frame)
    if (pageErrors.length || httpErrors.length || seen.missing.size) throw Error([...pageErrors, ...httpErrors, ...seen.missing].join())
    if (!video.stdin.write(Buffer.from(url.split(',')[1], 'base64'))) await once(video.stdin, 'drain')
  }
  video.stdin.end()
  if ((await done)[0] !== 0) throw Error('Video encoding failed')
} finally {
  video?.kill()
  await browser?.close()
  site.stop()
}
