// Run against the checkout's engine and the pinned, surveyed SF release. The fixture
// constrains a mounted solver body to a repeatable path so traffic cannot end the run early.
// The car still advances between samples and reports real impacts through the physics bridge.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pilotDirectory } from '../serve/studio.mjs'
import { arg, has, here, start } from './kit.mjs'

const dir = pilotDirectory(here, 'tiles')
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const index = { levels: manifest.levels.map(({ size, gstep }) => ({ size, gstep })),
  tiles: manifest.levels.map(l => Object.keys(l.tiles).map(k => k.split('_').map(Number))), squares: [] }
const phone = has('phone')
const { city, check, failures, finish } = await start()
try {
  let fineTiles = 0
  const pipelineErrors = []
  const page = await city('tier=' + (phone ? 'phone' : 'auto') + '&bay=1&at=52008,75,67056&look=170,-7&rest=0', {
    phone, size: phone ? [390, 844] : [1280, 720], beforeGoto: async page => {
      page.on('console', message => {
        if (message.type() === 'error' && /pipeline could not be compiled|GPUPipelineError/i.test(message.text())) pipelineErrors.push(message.text())
      })
      await page.route('**/bay/tiles/**', route => {
        const path = new URL(route.request().url()).pathname.slice(5)
        if (path === 'tiles/index.json') return route.fulfill({ json: index })
        if (path.startsWith('tiles/0/')) fineTiles++
        return route.fulfill({ path: join(dir, path) })
      })
      await page.route('**/bay/earth/**', route => route.fulfill({ status: 204 }))
      const map = join(arg('dist', join(here, 'dist-sf')), 'bay/map.bin')
      if (existsSync(map)) await page.route('**/bay/map.bin*', route => route.fulfill({ path: map }))
    },
  })
  await page.waitForFunction(() => globalThis.engine?.world?.stats?.ready > 0 && globalThis.engine.alive, null, { timeout: 120000 })
  const result = await page.evaluate(async () => {
    const e = globalThis.engine, w = e.world, device = e.gpu.device
    const lost = []
    device.lost.then(info => lost.push({ reason: info.reason, message: info.message }))
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    if (e.me.on) e.me.walk(false)
    let car
    for (let i = 0; i < 6 && !car; i++) { await sleep(800); car = await e.summonCar() }
    if (!car) throw new Error('No SF vehicle')
    const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front]
    const place = (x, z, yaw, speed) => {
      const q = own - yaw
      e.alive.place(car, [x * 10, e.ground(x, z) * 10 + 8, z * 10], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      e.alive.kick(car, [speed * 10 * Math.cos(yaw), 0, speed * 10 * Math.sin(yaw)])
    }
    // Powell south to Sutter, hairpin back to Pine, unannounced west turn, then reverse.
    const bearing = Math.atan2(349, 63), ux = Math.cos(bearing), uz = Math.sin(bearing)
    const speed = 150 * 0.44704
    w.raceLine = new Float64Array([520080,670560,520710,674050,520310,671990,520140,670930])
    place(52008, 67056, bearing, 0)
    e.alive.race.keep = true
    e.alive.mount(car)
    for (let n = 0; n < 120; n++) {
      await sleep(250)
      if (w.levels.slice(0, 3).every(l => l.state.every(s => s === 3))) break
    }
    const { vendor, architecture, isFallbackAdapter } = e.gpu.adapter.info
    const { TIER } = await import('/page/bay.ts')
    const initial = { tier: TIER, vendor, architecture, isFallbackAdapter, grid: w.levels[0].grid, ready: w.stats.ready, wanted: w.stats.wanted, pool: w.stats.poolUsed, full: w.stats.full, lacking: w.stats.lacking }
    const gaps = [], phases = new Set()
    let minM = Infinity, cone = 0, holes = 0, motion = 0, off = 0, missing = 0, unmounted = 0, branches = 0, lastX = e.pose.x, lastZ = e.pose.z
    let rearHoles = 0, reversalFrames = 0, wheelMask = 0
    const audit = (angle, reversing) => {
      const hx = Math.cos(angle), hz = Math.sin(angle), eye = w.lastEye
      minM = Math.min(minM, w.wholeAhead(0, hx, hz) / 10)
      if (reversing) {
        reversalFrames++
        for (const [dx,dz] of [[-hx,-hz],[hz,-hx],[-hz,hx]]) {
          if (w.wholeAhead(1, dx, dz) < 1000) rearHoles++
        }
      }
      for (let li = 0; li <= 2; li++) {
        const l = w.levels[li], o = l.origin, g = l.grid, size = 64 << li
        // A whole but undersized box also leaves holes outside its edges.
        if (li && Math.min(eye[0] - o[0] * size, (o[0] + g[0]) * size - eye[0],
          eye[2] - o[2] * size, (o[2] + g[2]) * size - eye[2]) < 1000) shortSkirt++
        for (let z = o[2]; z < o[2] + g[2]; z++) for (let x = o[0]; x < o[0] + g[0]; x++) {
          const a = (x + 0.5) * size - eye[0], b = (z + 0.5) * size - eye[2]
          const along = a * hx + b * hz
          if (li ? a * a + b * b > 1000 ** 2 : along < 0 || Math.abs(a * hz - b * hx) > along * Math.tan(Math.PI / 12)) continue
          for (let y = o[1]; y < o[1] + g[1]; y++) {
            const i = l.slot(x, y, z)
            if (l.state[i] !== 3 || l.top[i] === 0x80000000) li ? holes++ : cone++
          }
        }
      }
    }
    let start, previous, firstZero = null, peakWanted = 0
    let worldChanged = false, shortSkirt = 0
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Traversal stopped')), 45000)
      const stop = e.watch(() => {
        const now = performance.now()
        if (previous) gaps.push(now - previous)
        previous = now; start ??= now
        const t = (now - start) / 1000
        if (t > 12.7) { clearTimeout(timeout); stop(); resolve(); return }
        let x, z, angle, v = speed
        if (t < 5.3) {
          phases.add('150 mph')
          x = 52008 + ux * speed * t; z = 67056 + uz * speed * t; angle = bearing
        } else if (t < 6.1) {
          phases.add('hairpin')
          const theta = Math.PI * (t - 5.3) / 0.8
          angle = bearing + theta; v = 3 * Math.PI / 0.8
          x = 52008 + ux * speed * 5.3 + 3 * (Math.sin(angle) - uz)
          z = 67056 + uz * speed * 5.3 - 3 * (Math.cos(angle) - ux)
        } else if (t < 9.3) {
          w.raceLine = null
          angle = bearing + Math.PI
          x = 52008 + ux * speed * (11.4 - t) - 6 * uz
          z = 67056 + uz * speed * (11.4 - t) + 6 * ux
        } else {
          phases.add(t < 11 ? 'shortcut' : 'J-turn')
          const along = Math.min(t - 9.3, 12.7 - t) * speed
          x = 52027 - uz * along; z = 67200 + ux * along
          angle = bearing + (t < 11 ? Math.PI / 2 : -Math.PI / 2)
        }
        motion += Math.hypot(e.pose.x - lastX, e.pose.z - lastZ)
        lastX = e.pose.x; lastZ = e.pose.z
        if (!w.streamHint) missing++
        if (e.alive.riding !== car) unmounted++
        if (t > 9.3 && w.streamHint?.end > 6) branches++
        if (Math.hypot(lastX - x, lastZ - z) > 35) off++
        // The course constraint keeps the test repeatable. Feed the game's
        // own key bindings before the turn and verify the wheel saw all axes.
        const wheel = e.alive.wheelDrive
        if (wheel) wheelMask |= (+!!wheel.steer) | (+!!wheel.brake << 1) | (+wheel.handbrake << 2)
        e.input.hold('KeyS', t >= 4.4 && t < 5.3)
        e.input.hold('KeyD', t >= 4.8 && t < 6.1)
        e.input.hold('KeyA', t >= 8.5 && t < 9.4)
        e.input.hold('Space', t >= 5.1 && t < 5.7 || t >= 11 && t < 11.4)
        // Recovery replaces the slot tables. A good number from a discarded
        // world cannot establish either the reach or the collision guarantee.
        if (w !== e.world || device !== e.gpu.device) {
          worldChanged = true
          clearTimeout(timeout)
          stop()
          resolve()
          return
        }
        peakWanted = Math.max(peakWanted, w.stats.wanted)
        audit(angle, t >= 11)
        if (minM === 0 && !firstZero) {
          const level = w.levels[0]
          firstZero = { t, ready: level.ready, slots: level.state.length, flying: level.flying, pending: w.pendingTakeCount }
        }
        place(x, z, angle, v)
      })
    })
    const trace = e.recorder.snapshotSync()
    const invisible = trace.diagnostics.workers.invisibleHit
    const impacts = trace.events.filter(event => event.kind === 'invisible_hit').map(event => ({ t: event.t, ...event.data }))
    gaps.sort((a,b) => a-b)
    return { initial, lost, worldChanged, shortSkirt, firstZero, peakWanted, impacts, full: w.stats.full, wanted: w.stats.wanted, scale: e.scale, gpu: e.gpuMs, frames: gaps.length, phases: [...phases], p99: gaps[Math.ceil(gaps.length * 0.99) - 1], max: gaps.at(-1),
      minM, cone, holes, rearHoles, reversalFrames, wheelMask, invisible, motion, off, missing, unmounted, branches, staged: w.stagedHits, faults: e.gpu.faults }
  })
  console.dir({ ...result, pipelineErrors }, { depth: null })
  check(!result.worldChanged && !result.lost.length && !pipelineErrors.length, 'same WebGPU device and world throughout, no pipeline errors')
  check(!result.initial.full && !result.full, 'all sector allocations fit the selected pool')
  check((result.initial.tier === 'phone') === phone, 'selected device profile')
  check(!result.shortSkirt, 'L1 and L2 boxes cover 100 m on every side')
  check(fineTiles >= 4 && result.motion > 600 && result.phases.length === 4 && !result.off && !result.missing && !result.unmounted && result.branches && !result.faults.length, 'live SF traversal, mounted and streaming throughout')
  check(result.wheelMask === 7 && result.staged > 0, 'steer, brake, handbrake and prebuilt columns exercised')
  check(result.reversalFrames && !result.rearHoles, 'rear and both sides at 100 m throughout reversal')
  check(result.p99 <= (phone ? 33.3 : 16.6), 'p99 frame budget')
  check(result.max <= 25, 'no frame over 25 ms')
  check(Number.isFinite(result.minM) && result.minM >= 40, '40 m L0 reach')
  check(!result.cone && !result.holes, 'ready 30 degree cone and 360 degree skirt')
  check(result.invisible === 0, 'no invisible impacts')
} catch (err) { failures.push(String(err)) }
await finish('stream-r3-gpu')
