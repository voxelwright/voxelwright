#!/usr/bin/env node
// Fast warm-tab San Francisco capture daemon & CLI (#2580):
// Eliminates both `sf/build.mjs` (~23 s) AND cold Chromium + shader compilation (~30 s) on every visual iteration.
//
// Modes:
//   1. Persistent warm daemon (boot Chrome ONCE, then snap/reload-rules/reload-page in seconds):
//      node engine/sf/live-snap.mjs daemon \
//        --url http://127.0.0.1:5745/sf/index.html \
//        [--port 5746] [--width 1600] [--height 900] [--quality high] [--hour 11]
//
//   2. Client against a running daemon:
//      node engine/sf/live-snap.mjs snap --daemon http://127.0.0.1:5746 \
//        --shots shots.json --out /tmp/snaps [--reload-rules | --reload-page]
//      node engine/sf/live-snap.mjs reload-rules --daemon http://127.0.0.1:5746
//      node engine/sf/live-snap.mjs reload-page --daemon http://127.0.0.1:5746
//      node engine/sf/live-snap.mjs eval --daemon http://127.0.0.1:5746 --code "engine.world.stats"
//      node engine/sf/live-snap.mjs close --daemon http://127.0.0.1:5746
//
//   3. Standalone one-shot (spins up `sf-overlay.mjs` directly, zero `sf/build.mjs`!):
//      node engine/sf/live-snap.mjs snap \
//        --dist engine/dist-sf --houses ~/.village/ws4/houses/clay_powell_v5.json \
//        --traits ~/.village/ws4/traits/sf_city_calibrated_v1.arc1 \
//        --shots shots.json --out /tmp/snaps [--width 1600] [--height 900] [--quality high] [--hour 11]
//
// Shot JSON schema (array of shots or `{ shots: [...] }`):
//   {
//     "name": "clay_front",
//     "at": [xM, yM, zM],               // camera world position in metres
//     "lookAt": [txM, tyM, tzM],        // OR lookDeg: [yawDeg, pitchDeg], OR yaw + pitch (radians)
//     "fov": 60,                        // optional vertical FOV in degrees
//     "hour": 11,                       // optional sun hour (0..24)
//     "rain": 0,                        // optional rain (0..1)
//     "fog": 0,                         // optional fog (0..1)
//     "settleFrames": 6,                // optional full-res TAA settle frames (default 6)
//     "out": "/tmp/custom.png"          // optional explicit output file path
//   }
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome, shotBuffer, turn } from '../test/kit.mjs'
import { mirrorPage } from '../test/lib/mirror.mjs'
import { overlay } from '../test/sf-overlay.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = resolve(HERE, '..')

const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help'
const has = (flag) => argv.includes(flag)
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const expandHome = (p) => (p ? resolve(p.replace(/^~(?=\/|$)/, homedir())) : null)

const STILL_PARAMS = {
  first: '0', arrival: '0', intro: '0', boards: '0', street: '0', people: '0',
  fire: '0', sound: '0', music: '0', rest: '0', scale: '1', fly: '1',
}

function buildBootUrl(baseUrl, { quality = 'high', hour = 11, rain = 0, at = null, look = null }) {
  const u = new URL(baseUrl)
  for (const [k, v] of Object.entries(STILL_PARAMS)) {
    if (!u.searchParams.has(k)) u.searchParams.set(k, v)
  }
  if (!u.searchParams.has('tier')) u.searchParams.set('tier', quality === 'ultra' ? 'ultra' : 'desktop')
  if (!u.searchParams.has('quality')) u.searchParams.set('quality', quality)
  if (!u.searchParams.has('hour')) u.searchParams.set('hour', String(hour))
  if (!u.searchParams.has('rain')) u.searchParams.set('rain', String(rain))
  if (at && !u.searchParams.has('at')) u.searchParams.set('at', at)
  if (look && !u.searchParams.has('look')) u.searchParams.set('look', look)
  return u.toString()
}

function resolveShotPose(shot) {
  const at = shot.at ?? [shot.x ?? shot.x_m, shot.y ?? shot.y_m, shot.z ?? shot.z_m]
  if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite)) {
    throw new Error(`shot ${shot.name ?? '?'}: missing valid [x, y, z] "at" position in metres`)
  }
  let yaw = 0, pitch = 0
  if (Array.isArray(shot.lookAt) && shot.lookAt.length === 3) {
    const dx = shot.lookAt[0] - at[0], dy = shot.lookAt[1] - at[1], dz = shot.lookAt[2] - at[2]
    yaw = Math.atan2(dx, -dz)
    pitch = Math.atan2(dy, Math.max(1e-6, Math.hypot(dx, dz)))
  } else if (Array.isArray(shot.lookDeg) && shot.lookDeg.length === 2) {
    yaw = (shot.lookDeg[0] * Math.PI) / 180
    pitch = (shot.lookDeg[1] * Math.PI) / 180
  } else if (Number.isFinite(shot.yawDeg) || Number.isFinite(shot.pitchDeg)) {
    yaw = ((shot.yawDeg ?? 0) * Math.PI) / 180
    pitch = ((shot.pitchDeg ?? 0) * Math.PI) / 180
  } else if (Number.isFinite(shot.yaw_deg) || Number.isFinite(shot.pitch_deg)) {
    yaw = ((shot.yaw_deg ?? 0) * Math.PI) / 180
    pitch = ((shot.pitch_deg ?? 0) * Math.PI) / 180
  } else {
    yaw = Number(shot.yaw ?? 0)
    pitch = Number(shot.pitch ?? 0)
  }
  return {
    x: at[0], y: at[1], z: at[2], yaw, pitch,
    fov: shot.fov ?? shot.fov_deg ?? null,
    hour: shot.hour ?? null,
    rain: shot.rain ?? null,
    fog: shot.fog ?? null,
    settleFrames: Math.max(2, Number(shot.settleFrames ?? 6)),
    timeoutMs: Math.max(3000, Number(shot.timeoutMs ?? 60_000)),
  }
}

async function dismissPausedMenu(page) {
  for (let i = 0; i < 12; i++) {
    const paused = await page.evaluate(() => {
      const sky = document.querySelector('#realm-sky, #realm .sky')
      const open = Boolean(sky && !sky.hasAttribute('hidden') && getComputedStyle(sky).display !== 'none')
      if (open) document.querySelector('#realm .fold')?.click()
      return open || Boolean(globalThis.engine?.menuPaused)
    })
    if (!paused) return false
    await page.waitForTimeout(200)
  }
  return Boolean(await page.evaluate(() => globalThis.engine?.menuPaused))
}

async function waitPageBoot(page, timeoutMs = 180_000) {
  await page.waitForFunction(
    () => document.documentElement.dataset.failed === '1'
      || Boolean(globalThis.engine?.pose && globalThis.engine?.world?.stats && globalThis.engine?.realmControls && globalThis.engine?.seen?.whole > 0),
    null,
    { timeout: timeoutMs },
  )
  if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) {
    const why = await page.evaluate(() => document.body?.innerText?.trim()?.slice(0, 600) ?? '')
    throw new Error(`live-snap: page failed to initialize WebGPU/engine${why ? `: ${why}` : ''}`)
  }
  if (await dismissPausedMenu(page)) {
    throw new Error('live-snap: page remained menuPaused behind settings drawer after boot')
  }
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' }).catch(() => {})
}

async function captureShots(page, shots, { outDir, defaultHour = 11, defaultRain = 0, defaultFog = 0 }) {
  if (outDir) mkdirSync(outDir, { recursive: true })
  // Re-ensure settings drawer is dismissed and HUD overlays stay hidden even after an SSE `wasm`/`code` auto-reload.
  if (await dismissPausedMenu(page)) {
    throw new Error('live-snap: page remained menuPaused before captureShots')
  }
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' }).catch(() => {})
  const results = []
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i]
    const name = shot.name ?? `shot_${String(i + 1).padStart(2, '0')}`
    const target = resolveShotPose(shot)
    const outFile = shot.out ? expandHome(shot.out) : join(outDir ?? '/tmp/vw-live-snaps', `${name}.png`)
    mkdirSync(dirname(outFile), { recursive: true })
    const t0 = Date.now()
    if (shot.width && shot.height) {
      await page.setViewportSize({ width: shot.width, height: shot.height })
    }
    const hour = target.hour ?? defaultHour
    const rain = target.rain ?? defaultRain
    const fog = target.fog ?? defaultFog
    await page.evaluate(({ x, y, z, yaw, pitch, fov, hour, rain, fog, groundEye }) => {
      const e = globalThis.engine
      globalThis.__vwSnapReadySince = 0
      e.scale = 0.25
      if (e.sunRoom) e.sunRoom.fixed = 64
      if (e.me?.on) e.me.walk(false)
      if (e.street) e.street.enabled = false
      e.off?.add?.('people')
      const ey = groundEye ? e.ground(x, z) + 1.65 : y
      e.pose.x = x; e.pose.y = ey; e.pose.z = z; e.pose.yaw = yaw; e.pose.pitch = pitch
      if (fov !== null && Number.isFinite(fov)) e.fov = fov
      if (!rain && !fog && e.realmControls?.sky) e.realmControls.sky.set('clear')
      if (hour !== null) e.hour = hour
      e.rain = rain
      e.fog = fog
      e.world?.noteTeleport?.()
      e.skyLut?.invalidate?.()
      e.envProbe?.invalidate?.()
    }, { ...target, hour, rain, fog, groundEye: Boolean(shot.groundEye) })

    // Wait for sectors, sun maps, GI warmup, and far/grass readiness to settle at the new camera position.
    const settled = await page.waitForFunction(() => {
      const e = globalThis.engine, s = e?.world?.stats
      if (!s) return false
      const farOk = !e.made || e.made()?.whole !== false
      const giParam = new URLSearchParams(location.search).get('gi')
      const giWant = !(giParam && /^(0|false|off)$/i.test(giParam)) && !e.off?.has?.('gi') && !e.march?.fastShadeOn
      const giOk = !giWant || !e.gi || Boolean(e.march?.giRan)
      const ok = s.wanted === 0 && s.stale === 0 && s.ready > 0 && !e.settling && !e.menuPaused && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0 && farOk && giOk
      const now = performance.now()
      if (!ok) { globalThis.__vwSnapReadySince = 0; return false }
      globalThis.__vwSnapReadySince ||= now
      return now - globalThis.__vwSnapReadySince >= 550
    }, null, { timeout: target.timeoutMs, polling: 100 }).then(() => true).catch(() => false)

    const diag = settled ? null : await page.evaluate(() => {
      const e = globalThis.engine, s = e?.world?.stats
      return { wanted: s?.wanted, stale: s?.stale, ready: s?.ready, settling: e?.settling, menuPaused: e?.menuPaused, undrawn: e?.march?.sun?.undrawn, spoiled: e?.march?.sun?.spoiled, farWhole: e?.made?.()?.whole, giRan: e?.march?.giRan }
    })

    // Switch back to native scale=1 and let TAA + GI + ReSTIR + grass + sun settle cleanly for `settleFrames` frames.
    await page.evaluate(async (frames) => {
      const e = globalThis.engine
      if (e.sunRoom) e.sunRoom.fixed = null
      e.scale = 1
      e.taa?.reset?.()
      e.gi?.reset?.()
      e.restir?.reset?.()
      const minFrames = Math.max(frames, 10)
      for (let k = 0; k < minFrames; k++) {
        await new Promise((r) => requestAnimationFrame(() => r()))
      }
    }, target.settleFrames)

    const buf = await shotBuffer(page, { requireCanvas: true })
    writeFileSync(outFile, buf)
    const ms = Date.now() - t0
    console.log(`live-snap: [${i + 1}/${shots.length}] ${name}  ${(ms / 1000).toFixed(2)} s  ${settled ? 'settled' : 'timeout'}${diag ? ' ' + JSON.stringify(diag) : ''}`)
    results.push({ name, out: outFile, bytes: buf.length, ms, settled, ...(diag ? { diag } : {}) })
  }
  return results
}

function readJsonBody(req) {
  return new Promise((res, rej) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return res({})
      try { res(JSON.parse(raw)) } catch (e) { rej(e) }
    })
    req.on('error', rej)
  })
}

async function runDaemon() {
  const baseUrl = arg('url', 'http://127.0.0.1:5745/sf/index.html')
  const port = Number(arg('port', '5746'))
  const width = Number(arg('width', '1600'))
  const height = Number(arg('height', '900'))
  const quality = arg('quality', 'high')
  const defaultHour = Number(arg('hour', '11'))
  const defaultRain = Number(arg('rain', '0'))
  const defaultFog = Number(arg('fog', '0'))
  const at = arg('at', null)
  const look = arg('look', null)

  const bootUrl = buildBootUrl(baseUrl, { quality, hour: defaultHour, rain: defaultRain, at, look })
  const back = await turn({ maxMs: 7_200_000 })
  const browser = await launchChrome()
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  await context.addInitScript((setup) => {
    localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false }))
  }, quality)
  await mirrorPage(context)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error('live-snap pageerror:', e.message.slice(0, 300))
  })
  const tBoot = Date.now()
  await page.goto(bootUrl)
  await waitPageBoot(page)
  const bootMs = Date.now() - tBoot
  console.log(`live-snap daemon: warm browser ready in ${(bootMs / 1000).toFixed(1)} s (${width}x${height}, quality=${quality})`)

  let lock = Promise.resolve()
  const serialized = (fn) => {
    const run = lock.then(fn, fn)
    lock = run.then(() => {}, () => {})
    return run
  }

  const sendJson = (res, status, obj) => {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length })
    res.end(body)
  }

  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/status' && req.method === 'GET') {
      void serialized(async () => {
        const info = await page.evaluate(() => ({
          url: location.href,
          frames: globalThis.engine?.frames ?? 0,
          pose: globalThis.engine?.pose ? { ...globalThis.engine.pose } : null,
          stats: globalThis.engine?.world?.stats ?? null,
        }))
        sendJson(res, 200, { ok: true, bootMs, errors: errors.length, ...info })
      }).catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }))
      return
    }
    if (u.pathname === '/reload-rules' && req.method === 'POST') {
      void serialized(async () => {
        const body = await readJsonBody(req)
        if (!body.allowStaleTiles) {
          return sendJson(res, 400, {
            ok: false,
            error: 'refusing /reload-rules without page reload (leaves stale built_over walls on already-loaded BAY1 tiles); use /reload-page or pass allowStaleTiles: true',
          })
        }
        const rulesUrl = body.url ?? `/__vw-live/rules.bin?t=${Date.now()}`
        const wait = body.wait !== false
        const timeoutMs = Number(body.timeoutMs ?? 12_000)
        const result = await page.evaluate(
          ({ url, wait, timeoutMs }) => globalThis.engine.reloadRules(url, { wait, timeoutMs }),
          { url: rulesUrl, wait, timeoutMs },
        )
        sendJson(res, 200, result)
      }).catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }))
      return
    }
    if (u.pathname === '/reload-page' && req.method === 'POST') {
      void serialized(async () => {
        const body = await readJsonBody(req)
        const t0 = Date.now()
        if (body.url) await page.goto(buildBootUrl(body.url, { quality, hour: defaultHour, rain: defaultRain }))
        else await page.reload()
        await waitPageBoot(page, Number(body.timeoutMs ?? 120_000))
        sendJson(res, 200, { ok: true, ms: Date.now() - t0 })
      }).catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }))
      return
    }
    if (u.pathname === '/snap' && req.method === 'POST') {
      void serialized(async () => {
        const body = await readJsonBody(req)
        const shots = Array.isArray(body.shots) ? body.shots : (body.shot ? [body.shot] : [])
        if (!shots.length) return sendJson(res, 400, { ok: false, error: 'missing shots array' })
        let reload = null
        if (body.reloadPage) {
          const t0 = Date.now()
          await page.reload()
          await waitPageBoot(page)
          reload = { kind: 'page', ms: Date.now() - t0 }
        } else if (body.reloadRules) {
          if (!body.allowStaleTiles) {
            return sendJson(res, 400, {
              ok: false,
              error: 'refusing --reload-rules pack swap without --reload-page (leaves stale built_over walls on loaded BAY1 tiles); use --reload-page or --allow-stale-tiles',
            })
          }
          const rulesUrl = typeof body.reloadRules === 'string' ? body.reloadRules : `/__vw-live/rules.bin?t=${Date.now()}`
          reload = {
            kind: 'rules',
            ...(await page.evaluate((url) => globalThis.engine.reloadRules(url, { wait: true }), rulesUrl)),
          }
        }
        const t0 = Date.now()
        const results = await captureShots(page, shots, {
          outDir: body.outDir ? expandHome(body.outDir) : null,
          defaultHour: body.hour ?? defaultHour,
          defaultRain: body.rain ?? defaultRain,
          defaultFog: body.fog ?? defaultFog,
        })
        sendJson(res, 200, { ok: true, totalMs: Date.now() - t0, reload, shots: results })
      }).catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }))
      return
    }
    if (u.pathname === '/eval' && req.method === 'POST') {
      void serialized(async () => {
        const body = await readJsonBody(req)
        const value = await page.evaluate(async (src) => {
          const fn = new Function('engine', `return (${src})`)
          return await fn(globalThis.engine)
        }, String(body.code ?? 'null'))
        sendJson(res, 200, { ok: true, value })
      }).catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }))
      return
    }
    if (u.pathname === '/close' && req.method === 'POST') {
      sendJson(res, 200, { ok: true })
      void shutdown()
      return
    }
    sendJson(res, 404, { ok: false, error: `unknown endpoint ${u.pathname}` })
  })

  const shutdown = async () => {
    server.close()
    await browser.close().catch(() => {})
    back()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address()
    console.log(`live-snap daemon: control API at http://127.0.0.1:${addr.port}`)
  })
}

function loadShotsFromArgs() {
  const shotsFile = expandHome(arg('shots', null))
  if (shotsFile) {
    const parsed = JSON.parse(readFileSync(shotsFile, 'utf8'))
    return Array.isArray(parsed) ? parsed : (parsed.shots ?? [])
  }
  const atStr = arg('at', null)
  if (!atStr) throw new Error('pass --shots <file.json> or --at x,y,z')
  const at = atStr.split(',').map(Number)
  const lookAtStr = arg('look-at', null)
  const lookStr = arg('look', null)
  const out = expandHome(arg('out', '/tmp/vw-live-snap.png'))
  return [{
    name: arg('name', 'shot'),
    at,
    ...(lookAtStr ? { lookAt: lookAtStr.split(',').map(Number) } : {}),
    ...(lookStr ? { lookDeg: lookStr.split(',').map(Number) } : {}),
    ...(arg('hour', null) !== null ? { hour: Number(arg('hour')) } : {}),
    ...(arg('rain', null) !== null ? { rain: Number(arg('rain')) } : {}),
    ...(arg('fog', null) !== null ? { fog: Number(arg('fog')) } : {}),
    out,
  }]
}

function postJson(url, payload) {
  return new Promise((resolveReq, rejectReq) => {
    const body = Buffer.from(JSON.stringify(payload))
    const req = httpRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
      timeout: 0,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = {}
        try { json = text ? JSON.parse(text) : {} } catch { /* handled below */ }
        if ((res.statusCode ?? 500) >= 400 || json.ok === false) {
          rejectReq(new Error(json.error ?? `HTTP ${res.statusCode}: ${text}`))
        } else {
          resolveReq(json)
        }
      })
    })
    req.on('error', rejectReq)
    req.end(body)
  })
}

async function runClientOrStandalone() {
  const daemonUrl = arg('daemon', null)
  if (cmd === 'reload-rules') {
    const base = daemonUrl ?? 'http://127.0.0.1:5746'
    const res = await postJson(`${base}/reload-rules`, { wait: !has('--no-wait') })
    console.log(JSON.stringify(res))
    return
  }
  if (cmd === 'reload-page') {
    const base = daemonUrl ?? 'http://127.0.0.1:5746'
    const res = await postJson(`${base}/reload-page`, {})
    console.log(JSON.stringify(res))
    return
  }
  if (cmd === 'eval') {
    const base = daemonUrl ?? 'http://127.0.0.1:5746'
    const res = await postJson(`${base}/eval`, { code: arg('code', 'null') })
    console.log(JSON.stringify(res.value, null, 2))
    return
  }
  if (cmd === 'close') {
    const base = daemonUrl ?? 'http://127.0.0.1:5746'
    await postJson(`${base}/close`, {})
    console.log('live-snap: daemon closed')
    return
  }
  if (cmd !== 'snap') {
    console.log(`Usage: node engine/sf/live-snap.mjs <daemon|snap|reload-rules|reload-page|eval|close> [options]`)
    process.exit(cmd === 'help' ? 0 : 2)
  }

  const shots = loadShotsFromArgs()
  const outDir = expandHome(arg('out', null))
  if (daemonUrl) {
    if (has('--reload-rules') && !has('--allow-stale-tiles')) {
      console.error('live-snap: refusing --reload-rules without page reload (leaves stale built_over walls on loaded tiles); use --reload-page instead.')
      process.exit(2)
    }
    const res = await postJson(`${daemonUrl}/snap`, {
      shots,
      outDir,
      reloadRules: has('--reload-rules'),
      allowStaleTiles: has('--allow-stale-tiles'),
      reloadPage: has('--reload-page'),
      ...(arg('hour', null) !== null ? { hour: Number(arg('hour')) } : {}),
      ...(arg('rain', null) !== null ? { rain: Number(arg('rain')) } : {}),
      ...(arg('fog', null) !== null ? { fog: Number(arg('fog')) } : {}),
    })
    if (res.reload) console.log(`live-snap: reloaded (${res.reload.kind}) in ${res.reload.ms} ms`)
    for (const s of res.shots) {
      console.log(`  ${s.name}  ${(s.ms / 1000).toFixed(2)} s  ${s.settled ? 'settled' : 'timeout'}${s.diag ? ' ' + JSON.stringify(s.diag) : ''}  -> ${s.out}`)
    }
    console.log(`live-snap: ${res.shots.length} shot(s) in ${(res.totalMs / 1000).toFixed(2)} s`)
    return
  }

  // Standalone one-shot mode using `sf-overlay.mjs` directly (skips `sf/build.mjs` completely!)
  const distDir = expandHome(arg('dist', process.env.ENGINE_SF_DIST ?? join(ENGINE_DIR, 'dist-sf')))
  const housesPath = expandHome(arg('houses', null))
  const traitsPath = expandHome(arg('traits', null))
  const width = Number(arg('width', '1600'))
  const height = Number(arg('height', '900'))
  const quality = arg('quality', 'high')
  const defaultHour = Number(arg('hour', '11'))
  const defaultRain = Number(arg('rain', '0'))
  const defaultFog = Number(arg('fog', '0'))
  const site = await overlay(distDir, ENGINE_DIR, { port: 0, houses: housesPath, traits: traitsPath })
  const firstPose = resolveShotPose(shots[0])
  const bootUrl = buildBootUrl(`${site.url}/sf/index.html`, {
    quality,
    hour: firstPose.hour ?? defaultHour,
    rain: firstPose.rain ?? defaultRain,
    at: `${firstPose.x},${firstPose.y},${firstPose.z}`,
    look: `${(firstPose.yaw * 180) / Math.PI},${(firstPose.pitch * 180) / Math.PI}`,
  })
  let back = () => {}, browser
  try {
    back = await turn({ maxMs: Math.max(600_000, shots.length * 60_000) })
    browser = await launchChrome()
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    await context.addInitScript((setup) => {
      localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false }))
    }, quality)
    await mirrorPage(context)
    const page = await context.newPage()
    page.on('pageerror', (e) => console.error('live-snap pageerror:', e.message.slice(0, 300)))
    const t0 = Date.now()
    await page.goto(bootUrl)
    await waitPageBoot(page)
    console.log(`live-snap: booted overlay in ${((Date.now() - t0) / 1000).toFixed(1)} s (${site.dist})`)
    const results = await captureShots(page, shots, { outDir, defaultHour, defaultRain, defaultFog })
    for (const s of results) {
      console.log(`  ${s.name}  ${(s.ms / 1000).toFixed(2)} s  ${s.settled ? 'settled' : 'timeout'}  -> ${s.out}`)
    }
  } finally {
    await browser?.close().catch(() => {})
    back()
    site.stop()
  }
}

if (cmd === 'daemon') await runDaemon()
else await runClientOrStandalone()
