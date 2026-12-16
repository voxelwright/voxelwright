// Assemble the two HSK1 variants once. Warm the real workbench in parallel,
// show exactly those bytes, and capture its WebGPU canvas after submission.
//   node engine/sf/assemble/game.mjs <assembly output> [--existing]
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reviewBrowser } from './review-browser.mjs'
import { serve } from '../../test/kit.mjs'
import { assertValidWheelId } from '../../page/wheel-pack.ts'
import { digest, packs, pictures, tiers } from '../packed-review.mjs'

function build(out, game, signal) {
  const script = fileURLToPath(new URL('../husk-pack.mjs', import.meta.url))
  const args = [script, join(out, 'car.glb'), join(out, 'car.json'), join(game, packs.desktop),
    '--core', join(out, 'car-core.json'), '--phone-out', join(game, packs.phone)]
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { signal, stdio: 'inherit' })
    p.once('error', reject)
    p.once('close', code => code === 0 ? resolve() : reject(new Error('Pack process exited ' + code)))
  })
}

// Evaluated in the game page. The canvas drawing buffer need only be held to
// the end of this microtask. Allow PNG compression and transfer to overlap
// the following pose. The collector accepts only the fixed set of file names.
async function capture(tier) {
  const w = globalThis.engine.workbench
  const { asset } = w.status()
  if (asset?.renderer !== 'husk' || asset.huskName !== tier || !asset.origin || !asset.boundsM) throw new Error('Wrong active game asset')
  const c = document.querySelector('body > canvas')
  const centre = asset.origin.map(v => v/10), [l, h] = asset.boundsM
  const pose = (x, y, z) => ({
    at: centre.map((v, i) => v + Math.max(l, 3*h) * [x,y,z][i]),
    lookAt: centre, fov: 31,
  })
  const saving = []
  async function shot(name, camera, left = 0, right = 0, lights = 0) {
    if (!w.setHuskDoors(left, right) || !w.setHuskLamps(lights, lights)) throw new Error('No moving door or lamp controls')
    // setCamera applies the pose before its two-frame settling promise. The
    // watch below captures the first actual submission with that pose.
    const moved = camera ? w.setCamera(camera) : null
    moved?.catch(() => {})
    if (moved) saving.push(moved)
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { stop(); reject(new Error('No rendered frame for ' + name)) }, 10000)
      const stop = engine.watch(() => {
        stop()
        clearTimeout(timeout)
        queueMicrotask(() => {
          const sent = new Promise(done => c.toBlob(done, 'image/png')).then(async blob => {
            if (!blob) throw new Error('Empty canvas for ' + name)
            const reply = await fetch('/factory-frame/' + tier + '-' + name + '.png', { method: 'POST', body: blob })
            if (!reply.ok) throw new Error('Could not save ' + name)
          })
          sent.catch(() => {}) // All transfers are joined below.
          saving.push(sent)
          resolve()
        })
      })
    })
  }
  await w.setLighting({ preset: 'nfs-white', rain: 0, fog: 0, rigYawDeg: 0 })
  await shot('front34', 'three-quarter')
  await shot('repeat', null)
  await shot('front', pose(.99, .08, 0))
  await shot('headlights', null, 0, 0, 1)
  await shot('right', pose(0, .12, 1.22))
  await shot('open-right', null, 0, 1.03)
  // Keep the illuminated gantry behind the lens at the opposite end too.
  await w.setLighting({ rigYawDeg: 180 })
  await shot('rear34', pose(-.85, .19, -.7))
  await shot('rear', pose(-.99, .08, 0))
  await shot('brakes', null, 0, 0, 1)
  await shot('left', pose(0, .12, -1.22))
  await shot('open-left', null, 1.03, 0)
  await Promise.all(saving)
  return { width: c.width, height: c.height, name: w.getHuskName() }
}

export async function renderGame(out, { existing = false } = {}) {
  const started = Date.now(), ms = () => Date.now() - started
  const game = join(out, 'game'), pics = join(game, 'pics')
  mkdirSync(pics, { recursive: true })
  const receipt = join(game, 'capture.json')
  rmSync(receipt, { force: true })
  const hashes = {}, times = {}, images = new Set(pictures)
  const read = (dir, name) => {
    const bytes = readFileSync(join(dir, name))
    hashes[name] = digest(bytes)
    return bytes
  }
  const wheel = JSON.parse(read(out, 'car.json')).wheel_id
  if (wheel) {
    assertValidWheelId(wheel)
    if (JSON.parse(read(out, 'wheel.json')).id !== wheel) throw new Error('Wrong wheel pack')
  }
  read(out, 'car.glb')
  const root = mkdtempSync(join(tmpdir(), 'car-review-'))
  const abort = new AbortController()
  const packing = (existing ? Promise.resolve() : build(out, game, abort.signal)).then(() => { times.packed = ms() })
  packing.catch(() => {})
  let browser, server
  const errors = []
  const close = () => { abort.abort(); void browser?.close().catch(() => {}); server?.stop() }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  try {
    writeFileSync(join(root, 'candidate.json'), read(out, 'car-core.json'))
    server = await serve('/dev/null', ['--workbench', '--workbench-dir', root])
    browser = await reviewBrowser()
    abort.signal.throwIfAborted()
    const page = browser.context.pages()[0] ?? await browser.context.newPage()
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)) })
    await page.route('**/factory-frame/*', async route => {
      const request = route.request(), name = new URL(request.url()).pathname.split('/').pop()
      const data = request.postDataBuffer()
      if (request.method() !== 'POST' || !data?.length || !images.delete(name)) return route.fulfill({ status: 400 })
      writeFileSync(join(pics, name), data)
      hashes[name] = digest(data)
      return route.fulfill({ status: 204 })
    })
    if (wheel) {
      const bytes = read(out, 'wheel.bin')
      await page.route('**/page/wheels/' + wheel + '.bin', r => r.fulfill({ body: bytes }))
    }
    for (const t of tiers) {
      await page.route('**/workbench/asset/husk/' + t + '.bin*', async route => {
        try {
          await packing
          times[t + 'Requested'] = ms()
          return route.fulfill({ body: read(game, packs[t]) })
        } catch (e) { errors.push(e.message); return route.abort() }
      })
    }
    const url = '/city?stage=workbench&asset=/workbench/asset/candidate.json&husk=desktop&scale=1&adapt=0&headless=1&fly=0&people=0&fire=0&hour=12.5&quality=high'
    await page.goto(server.url + url, { waitUntil: 'domcontentloaded' })
    await packing
    await page.waitForFunction(() => globalThis.engine?.workbench?.getHuskDisplay?.() === true, null, { timeout: 90000 })
    times.ready = ms()
    const frames = {}
    for (const tier of tiers) {
      if (tier === 'phone' && !await page.evaluate(t => engine.workbench.setHuskDisplay(true, t, true), tier)) throw new Error('Phone pack did not load')
      await page.waitForFunction(() => engine.workbench.huskWheelsDrawn(), null, { timeout: 20000, polling: 'raf' })
      frames[tier] = await page.evaluate(capture, tier)
      if (!hashes[packs[tier]] || frames[tier].name !== tier) throw new Error('Game did not display ' + tier)
      times[tier] = ms()
    }
    if (images.size) throw new Error('Missing frames: ' + [...images])
    if (errors.length) throw new Error(errors.join('\n'))
    console.log('Game review (elapsed ms)', times)
    writeFileSync(receipt, JSON.stringify({ hashes, times, frames }, null, 2) + '\n')
  } finally {
    process.off('SIGINT', close)
    process.off('SIGTERM', close)
    abort.abort()
    await packing.catch(() => {})
    await browser?.close().catch(() => {})
    server?.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, option] = process.argv.slice(2)
  if (!out || (option && option !== '--existing')) throw new Error('usage: game.mjs <assembly output> [--existing]')
  await renderGame(resolve(out), { existing: !!option })
}
