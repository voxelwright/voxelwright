// Private comparison for #1437. Both builds and the renderer are frozen at staging.
// The first two cameras use the positions and yaw of the reserved Mapillary views.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, has, launchChrome, still, turn } from '../test/kit.mjs'
import { overlay } from '../test/sf-overlay.mjs'
import { ANCHORS } from '../test/style-c-anchors.mjs'

const study = arg('study'), phase = arg('phase')
if (!study || !['before', 'after'].includes(phase)) throw new Error('Supply --study DIR --phase before|after')
const pins = JSON.parse(readFileSync(join(study, 'comparison.json')))
if (has('dist')) throw new Error('Both captures use the staged builds. Supply --dist to the bake instead.')
const dist = join(study, phase === 'before' ? 'baseline' : 'dist')
const out = join(study, phase)
const release = JSON.parse(readFileSync(join(dist, 'sf/current.json'))).release
if (!release || release !== pins[phase]) throw new Error('Release differs from the staged ' + phase + ' pin')
const only = arg('only')
const views = [
  { name: 'columbus', at: [51947.8, 27.4, 66207.3], yaw: 80, pitch: 0, fov: 70 }, // 1194860254413003
  { name: 'union', at: [52164.5, 36.6, 66135.9], yaw: 34, pitch: 0, fov: 70 }, // 1139208080050415
  ANCHORS.find(a => a.name === 'skyline-street'),
  { name: 'wedge', at: [52182.2, 26.6, 66398.9], yaw: 358, pitch: 0, fov: 70 }, // 1095193428863314
].filter(camera => !only || camera.name === only)
if (!views.length) throw new Error('Unknown camera ' + only)
mkdirSync(out, { recursive: true })
const site = await overlay(dist, join(study, 'renderer'))
const back = await turn()
let browser
try {
  browser = await launchChrome()
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  const query = new URLSearchParams({
    first: '0', arrival: '0', boards: '0', street: '0', people: '0', sound: '0', music: '0', rest: '0',
    scale: '1', style: 'c', tier: 'desktop', quality: 'high', at: views[0].at.join(','), hour: '12.5',
  })
  await page.goto(site.url + '/sf/index.html?' + query)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole, null, { timeout: 180_000 })
  for (const camera of views) {
    await page.evaluate(({ at: [x, y, z], yaw, pitch, fov }) => {
      const e = globalThis.engine
      e.scale = 0.25
      if (e.me?.on) e.me.walk(false)
      Object.assign(e.pose, { x, y, z, yaw: yaw * Math.PI / 180, pitch: pitch * Math.PI / 180 })
      e.fov = fov
      e.realmControls.sky.set('clear')
      e.hour = 12.5
      e.fog = e.rain = 0
      e.skyLut?.invalidate()
      e.envProbe?.invalidate()
    }, camera)
    await page.waitForFunction(() => globalThis.engine.far?.whole && globalThis.engine.march.glassReady !== false, null, { timeout: 120_000 })
    await still(page, { sun: true })
    const { frame, ...info } = await page.evaluate(async () => {
      const e = globalThis.engine
      e.scale = 1
      e.taa?.reset()
      for (let i = 0; i < 32; i++) await new Promise(requestAnimationFrame)
      const canvas = document.querySelector('canvas')
      const { eye, forward, tanHalf } = e.view()
      const frame = canvas.toDataURL('image/png').split(',')[1]
      return { eye: [...eye], forward: [...forward], fov: 360 * Math.atan(tanHalf) / Math.PI,
        width: canvas.width, height: canvas.height, release: (await e.tiles.where()).release,
        failed: e.tiles.tally.failed + e.far.stats.failed, frame }
    })
    const yaw = camera.yaw * Math.PI / 180, pitch = camera.pitch * Math.PI / 180
    const forward = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
    if (info.width !== 1280 || info.height !== 720 || info.failed !== 0 || info.release !== release || errors.length ||
        info.forward.some((v, i) => Math.abs(v - forward[i]) > 1e-5) ||
        Math.abs(info.fov - camera.fov) > 1e-5 || info.eye.some((v, i) => Math.abs(v - camera.at[i] * 10) > 0.1)) {
      throw new Error(JSON.stringify({ camera, info, errors }))
    }
    writeFileSync(join(out, camera.name + '.png'), Buffer.from(frame, 'base64'))
    writeFileSync(join(out, camera.name + '.json'), JSON.stringify(info) + '\n')
    console.log(camera.name, info.release.slice(0, 12))
  }
} finally {
  await browser?.close()
  back()
  site.stop()
}
