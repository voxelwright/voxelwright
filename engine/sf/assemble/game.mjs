// Assemble both HSK1 variants while starting the browser. Draw the isolated
// workbench vehicle pass by default or the full workbench scene for diagnosis.
//   node engine/sf/assemble/game.mjs <assembly output> [--existing] [--scene]
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reviewBrowser } from './review-browser.mjs'
import { serve } from '../../test/kit.mjs'
import { assertValidWheelId } from '../../page/wheel-pack.ts'
import { digest, packs, pictures, tiers } from '../packed-review.mjs'

function build(out, glbPath, game, desktop, signal, onDesktop) {
  const script = fileURLToPath(new URL('../husk-pack.mjs', import.meta.url))
  const args = [script, glbPath, join(out, 'car.json'), join(game, packs.desktop),
    '--core', join(out, 'car-core.json'), '--phone-out', join(game, packs.phone), '--preview-desktop', desktop]
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { signal, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    p.once('message', onDesktop)
    p.once('error', reject)
    p.once('close', code => code === 0 ? resolve() : reject(new Error('Pack process exited ' + code)))
  })
}

// Keep full-resolution PNGs off the debugging protocol (it base64-encodes
// every intercepted request). Only this run's loopback page may submit, once
// per known pose. Never expose an upload endpoint in the game server.
export async function collectFrames(origin, save) {
  const pending = new Set(pictures), key = '/' + randomUUID() + '/'
  const server = createServer(async (req, res) => {
    const name = req.url.slice(key.length)
    const size = Number(req.headers['content-length'])
    if (req.method !== 'POST' || req.headers.origin !== origin || !req.url.startsWith(key) ||
        !(size > 0 && size <= 12 * 1024 * 1024) || !pending.delete(name)) {
      res.writeHead(403).end()
      return
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const png = Buffer.concat(chunks)
      if (png.length !== size || png.readUInt32BE(0) !== 0x89504e47) throw new Error('Invalid frame')
      save(name, png)
      res.writeHead(204).end()
    } catch {
      pending.add(name)
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + key,
    pending,
    stop() { server.close(); server.closeAllConnections() },
  }
}

// [name, camera relative to span, driver angle, passenger angle, lamps, rig yaw]
const poses = [
  ['front34', .92, .24, .88], ['repeat', .92, .24, .88],
  ['front', 1.14, .08, 0], ['headlights', 1.14, .08, 0, 0, 0, 1],
  ['right', 0, .12, 1.22], ['open-right', 0, .12, 1.22, 0, 1.03],
  ['rear34', -.92, .21, -.81, 0, 0, 0, 180],
  ['rear', -1.14, .08, 0, 0, 0, 0, 180], ['brakes', -1.14, .08, 0, 0, 0, 1, 180],
  ['left', 0, .12, -1.22, 0, 0, 0, 180], ['open-left', 0, .12, -1.22, 1.03, 0, 0, 180],
]

// Evaluated in the game page. The canvas drawing buffer need only be held to
// the end of this microtask. Allow PNG compression and transfer to overlap
// the following pose. The collector accepts only the fixed set of file names.
async function capture({ tier, upload, poses }) {
  const w = globalThis.engine.workbench
  const { asset } = w.status()
  if (asset?.renderer !== 'husk' || asset.huskName !== tier || !asset.origin || !asset.boundsM) throw new Error('Wrong active game asset')
  const c = document.querySelector('body > canvas')
  const centre = asset.origin.map(v => v/10), [l, h] = asset.boundsM
  const pose = (x, y, z) => ({
    at: centre.map((v, i) => v + Math.max(l, 3*h) * [x,y,z][i]),
    lookAt: centre, fov: 31,
  })
  const saving = [], timings = {}, started = performance.now()
  async function shot(name, camera, left = 0, right = 0, lights = 0) {
    if (!w.setHuskDoors(left, right) || !w.setHuskLamps(lights, lights)) throw new Error('No moving door or lamp controls')
    // setCamera applies the pose before its two-frame settling promise. The
    // watch below captures the first actual submission with that pose.
    const moved = camera ? w.setCamera(camera) : null
    moved?.catch(() => {})
    if (moved) saving.push(moved)
    if (name === 'front34') await moved
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { stop(); reject(new Error('No rendered frame for ' + name)) }, 10000)
      const stop = engine.watch(() => {
        stop()
        clearTimeout(timeout)
        queueMicrotask(() => {
          timings[name] = Math.round(performance.now() - started)
          const sent = new Promise(done => c.toBlob(done, 'image/png')).then(async blob => {
            if (!blob) throw new Error('Empty canvas for ' + name)
            const reply = await fetch(upload + tier + '-' + name + '.png', {
              method: 'POST', body: blob.slice(), signal: AbortSignal.timeout(15000), credentials: 'omit',
            })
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
  for (const [name, x, y, z, left, right, lamps, yaw] of poses) {
    if (name === 'rear34') await w.setLighting({ rigYawDeg: yaw })
    const camera = name === 'front34' ? 'three-quarter' : left || right || lamps || name === 'repeat' ? null : pose(x, y, z)
    await shot(name, camera, left, right, lamps)
  }
  await Promise.all(saving)
  return { width: c.width, height: c.height, name: w.getHuskName(), timings }
}

export async function renderGame(out, { existing = false, scene = false, glb = null } = {}) {
  const started = Date.now(), ms = () => Date.now() - started
  const game = join(out, 'game'), pics = join(game, 'pics')
  mkdirSync(pics, { recursive: true })
  const receipt = join(game, 'capture.json')
  rmSync(receipt, { force: true })
  const hashes = {}, times = {}, sizes = {}
  const read = (dir, name) => {
    const bytes = readFileSync(join(dir, name))
    sizes[name] = bytes.byteLength
    hashes[name] = digest(bytes)
    return bytes
  }
  const wheel = JSON.parse(read(out, 'car.json')).wheel_id
  let wheelMeta
  if (wheel) {
    assertValidWheelId(wheel)
    wheelMeta = JSON.parse(read(out, 'wheel.json'))
    if (!wheelMeta.ok || wheelMeta.id !== wheel) throw new Error('Wrong wheel pack')
  }
  const glbPath = glb ? resolve(glb) : join(out, 'car.glb')
  {
    const bytes = readFileSync(glbPath)
    sizes['car.glb'] = bytes.byteLength
    hashes['car.glb'] = digest(bytes)
  }
  const root = mkdtempSync(join(tmpdir(), 'car-review-'))
  mkdirSync(join(root, 'husk'))
  const desktop = join(root, 'husk', 'desktop.bin')
  const abort = new AbortController()
  const preview = Promise.withResolvers()
  const packing = (existing ? Promise.resolve() : build(out, glbPath, game, desktop, abort.signal, preview.resolve)).then(() => { times.packed = ms() })
  // Settle the request even if the child exits before it can send a preview.
  packing.then(preview.resolve, preview.reject)
  preview.promise.catch(() => {})
  let browser, server, collector
  const errors = []
  const close = () => { abort.abort(); void browser?.close().catch(() => {}); server?.stop() }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  try {
    const core = read(out, 'car-core.json')
    writeFileSync(join(root, 'candidate.json'), core)
    server = await serve('/dev/null', ['--workbench', '--workbench-dir', root])
    browser = await reviewBrowser()
    abort.signal.throwIfAborted()
    const page = browser.context.pages()[0] ?? await browser.context.newPage()
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)) })
    collector = await collectFrames(server.url, (name, data) => {
      writeFileSync(join(pics, name), data)
      hashes[name] = digest(data)
    })
    await page.route('**/favicon.ico', r => r.fulfill({ status: 204 }))
    if (wheel) {
      const bytes = read(out, 'wheel.bin')
      if (wheelMeta.sha256 && wheelMeta.sha256 !== hashes['wheel.bin']) throw new Error('Wheel bytes differ from the fitted wheel')
      await page.route('**/page/wheels/' + wheel + '.bin', r => r.fulfill({ body: bytes }))
    }
    for (const t of tiers) {
      await page.route('**/workbench/asset/husk/' + t + '.bin*', async route => {
        try {
          const early = await (t === 'desktop' ? preview.promise : packing)
          times[t + 'Requested'] = ms()
          if (early) {
            const data = readFileSync(desktop)
            sizes[packs[t]] = data.byteLength
            hashes[packs[t]] = digest(data)
          } else writeFileSync(join(root, 'husk', t + '.bin'), read(game, packs[t]))
          return route.continue()
        } catch (e) { errors.push(e.message); return route.abort() }
      })
    }
    let frames = {}
    if (!scene) {
      const module = readFileSync(new URL('./studio.mjs', import.meta.url))
      await page.route('**/factory-review.js', r => r.fulfill({ contentType: 'text/javascript', body: module }))
      await page.goto(server.url + '/workbench/asset/candidate.json')
      times.ready = ms()
      const result = page.evaluate(async args => (await import('/factory-review.js')).render(args),
        { upload: collector.url, wheel, size: JSON.parse(core).size, poses, tiers })
      result.catch(() => {})
      let timeout
      try {
        await packing
        frames = await Promise.race([result, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Timed out drawing the game packs')), 60000)
        })])
        times.rendered = ms()
      } finally { clearTimeout(timeout) }
    } else {
      const url = '/city?stage=workbench&asset=/workbench/asset/candidate.json&husk=desktop&scale=1&adapt=0&headless=1&fly=0&people=0&fire=0&hour=12.5&quality=high'
      await page.goto(server.url + url, { waitUntil: 'domcontentloaded' })
      await packing
      await page.waitForFunction(() => globalThis.engine?.workbench?.getHuskDisplay?.() === true, null, { timeout: 90000 })
      times.ready = ms()
      for (const tier of tiers) {
        if (tier === 'phone' && !await page.evaluate(t => engine.workbench.setHuskDisplay(true, t, true), tier)) throw new Error('Phone pack did not load')
        await page.waitForFunction(() => engine.workbench.huskWheelsDrawn(), null, { timeout: 20000, polling: 'raf' })
        times[tier + 'Loaded'] = ms()
        frames[tier] = await page.evaluate(capture, { tier, upload: collector.url, poses })
        times[tier] = ms()
      }
    }
    if (hashes[packs.desktop] !== digest(readFileSync(join(game, packs.desktop)))) throw new Error('Desktop pack changed during review')
    for (const tier of tiers) {
      if (!hashes[packs[tier]] || frames[tier]?.name !== tier || (!scene && frames[tier].bytes !== sizes[packs[tier]])) {
        throw new Error('Game did not display ' + tier)
      }
    }
    if (collector.pending.size) throw new Error('Missing frames: ' + [...collector.pending])
    if (errors.length) throw new Error(errors.join('\n'))
    console.log('Game review (elapsed ms)', times)
    writeFileSync(receipt, JSON.stringify({ renderer: scene ? 'workbench' : 'studio', hashes, times, frames }, null, 2) + '\n')
  } finally {
    process.off('SIGINT', close)
    process.off('SIGTERM', close)
    abort.abort()
    collector?.stop()
    await packing.catch(() => {})
    await browser?.close().catch(() => {})
    server?.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, ...rest] = process.argv.slice(2)
  let existing = false, scene = false, glb = null
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--existing') existing = true
    else if (rest[i] === '--scene') scene = true
    else if (rest[i] === '--glb' && i + 1 < rest.length) glb = rest[++i]
    else throw new Error('usage: game.mjs <assembly output> [--existing] [--scene] [--glb <car.glb>]')
  }
  if (!out) throw new Error('usage: game.mjs <assembly output> [--existing] [--scene] [--glb <car.glb>]')
  await renderGame(resolve(out), { existing, scene, glb })
}
