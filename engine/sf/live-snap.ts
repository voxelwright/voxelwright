#!/usr/bin/env node
// Fast warm-tab San Francisco capture daemon & CLI (#2580):
// Eliminates both `sf/build.ts` (~23 s) AND cold Chromium + shader compilation (~30 s) on every visual iteration.
//
// Modes:
//   1. Persistent warm daemon (boot Chrome ONCE, then snap/reload-rules/reload-page in seconds):
//      node engine/sf/live-snap.ts daemon \
//        --url http://127.0.0.1:5745/sf/index.html \
//        [--port 5746] [--width 1600] [--height 900] [--quality high] [--hour 11]
//
//   2. Client against a running daemon:
//      node engine/sf/live-snap.ts snap --daemon http://127.0.0.1:5746 \
//        --shots shots.json --out /tmp/snaps [--reload-rules | --reload-page]
//      node engine/sf/live-snap.ts reload-rules --daemon http://127.0.0.1:5746
//      node engine/sf/live-snap.ts reload-page --daemon http://127.0.0.1:5746
//      node engine/sf/live-snap.ts eval --daemon http://127.0.0.1:5746 --code "engine.world.stats"
//      node engine/sf/live-snap.ts close --daemon http://127.0.0.1:5746
//
//   3. Standalone one-shot (spins up `sf-overlay.mjs` directly, zero `sf/build.ts`!):
//      node engine/sf/live-snap.ts snap \
//        --dist engine/dist-sf --houses ~/.village/ws4/houses/clay_powell_v5.json \
//        [--far ~/.village/ws4/towers-clean/far-city] \
//        [--coarse ~/.village/ws4/towers-clean/coarse1] \
//        [--traits ~/.village/ws4/traits/sf_city_calibrated_v1.arc1] \
//        --shots shots.json --out /tmp/snaps [--width 1600] [--height 900] [--quality high] [--hour 11] [--query farreach=0] [--eval 'engine.world.stats']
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
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome, shotBuffer, turn } from '../test/kit.mjs'
import { mirrorPage } from '../test/lib/mirror.ts'
import { overlay } from '../test/sf-overlay.mjs'
import { bakeHouseFar } from './far/houses.ts'
import type { FiniteOnly, TurnOptions } from './shapes.ts'
import type { ReleaseLevel } from './street-core.ts'
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser, Page } from 'playwright'

/** The page's `engine.reloadRules`, which the city's tools-api.ts makes: engine code may not import it from a game. */
type ReloadRules = (source: string, options: { wait?: boolean; timeoutMs?: number }) => Promise<{ ok: boolean; houses: number; bytes: number; ms: number; settled: boolean }>

declare global {
  // The state of the wait for one shot, on the page's clock (`captureShots`).
  /** When the camera was last moved. */
  var __vwSnapJumped: number
  /** Whether the world has asked for anything since. */
  var __vwSnapAsked: boolean
  /** Since when everything has been there, or 0. */
  var __vwSnapReadySince: number
}

/** A shot as a file, a client or the command line says it: the schema above, and the other spellings that are taken. `resolveShotPose` refuses one with no position. */
export interface Shot {
  name?: string
  at?: number[]
  x?: number
  y?: number
  z?: number
  x_m?: number
  y_m?: number
  z_m?: number
  lookAt?: number[]
  lookDeg?: number[]
  yawDeg?: number
  pitchDeg?: number
  yaw_deg?: number
  pitch_deg?: number
  /** Radians, as is `pitch`. */
  yaw?: number
  pitch?: number
  fov?: number
  fov_deg?: number
  hour?: number
  rain?: number
  fog?: number
  settleFrames?: number
  timeoutMs?: number
  out?: string | null
  width?: number
  height?: number
  /** Stand the eye 1.65 m over the ground, whatever `y` says. */
  groundEye?: boolean
}
/** A shot's camera, in metres and radians. Null is what the shot leaves to the page or the run. */
interface ShotPose {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  fov: number | null
  hour: number | null
  rain: number | null
  fog: number | null
  settleFrames: number
  timeoutMs: number
}
/** What drew the skyline: tiles still drawn as coarse cells, tiles covered, faces held, and whether every band was there. */
interface Skyline { cells: number; covered: number; held: number; whole: boolean }
interface ShotResult { name: string; out: string; bytes: number; ms: number; settled: boolean; far: Skyline | null }
interface CaptureOptions { outDir: string | null; defaultHour?: number; defaultRain?: number; defaultFog?: number; /** An expression the page answers after each shot. */ evaluate?: string | null }
interface BootOptions { quality?: string; hour?: number; rain?: number; at?: string | null; look?: string | null; packs?: number | null }

/** What the daemon is asked, in one body for all its addresses. */
interface DaemonRequest {
  url?: string
  wait?: boolean
  timeoutMs?: number
  shots?: Shot[]
  shot?: Shot
  reloadPage?: boolean
  /** Rules at another address than the overlay's own, if a string. */
  reloadRules?: boolean | string
  outDir?: string | null
  hour?: number
  rain?: number
  fog?: number
  code?: string
}
/** What it answers: each address fills its own. */
interface DaemonAnswer {
  ok?: boolean
  error?: string
  ms?: number
  value?: unknown
  totalMs?: number
  reload?: { kind: string; ms: number } | null
  shots?: ShotResult[]
}
/** The far model to serve in place of the release's: a folder of it, or one just baked. */
type FarOverlay = string | Awaited<ReturnType<typeof bakeHouseFar>> | null

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = resolve(HERE, '..')

const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help'
const has = (flag: string) => argv.includes(flag)
const arg = <Fallback extends string | null = null>(name: string, fallback = null as Fallback): string | Fallback => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
/** Null for no path at all, or an empty one. */
const expandHome = (p: string | null) => (p ? resolve(p.replace(/^~(?=\/|$)/, homedir())) : null)

const STILL_PARAMS = {
  first: '0', arrival: '0', intro: '0', boards: '0', street: '0', people: '0',
  fire: '0', sound: '0', music: '0', rest: '0', scale: '1', fly: '1',
}

function buildBootUrl(baseUrl: string | URL, { quality = 'high', hour = 11, rain = 0, at = null, look = null, packs = null }: BootOptions) {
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
  // (`--query farreach=0`: any of the page's own switches, over what is set here.)
  for (const [k, v] of new URLSearchParams(arg('query', ''))) u.searchParams.set(k, v)
  if (packs !== null && !u.searchParams.has('packs')) u.searchParams.set('packs', String(packs))
  return u.toString()
}

function resolveShotPose(shot: Shot): ShotPose {
  const at: (number | undefined)[] = shot.at ?? [shot.x ?? shot.x_m, shot.y ?? shot.y_m, shot.z ?? shot.z_m]
  if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite as FiniteOnly)) {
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
    timeoutMs: Math.max(3000, Number(shot.timeoutMs ?? 25_000)),
  }
}

async function waitPageBoot(page: Page, timeoutMs = 180_000) {
  await page.waitForFunction(
    () => document.documentElement.dataset.failed === '1'
      || Boolean(globalThis.engine?.pose && globalThis.engine?.world?.stats && globalThis.engine?.seen?.first > 0),
    null,
    { timeout: timeoutMs },
  )
  if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) {
    throw new Error('live-snap: page failed to initialize WebGPU/engine')
  }
  // Dismiss auto-opened realm settings menu if present so `menuPaused` is false.
  for (let i = 0; i < 6; i++) {
    const paused = await page.evaluate(() => {
      const sky = document.querySelector('#realm-sky, #realm .sky')
      const open = Boolean(sky && !sky.hasAttribute('hidden') && getComputedStyle(sky).display !== 'none')
      if (open) document.querySelector<HTMLElement>('#realm .fold')?.click()
      return open || Boolean(globalThis.engine?.menuPaused)
    })
    if (!paused) break
    await page.waitForTimeout(150)
  }
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' }).catch(() => {})
}

/** What drew a shot's skyline, for its line in the log. */
const farLine = ({ far }: ShotResult) => (far ? `  (far: ${far.cells} tiles still cells, ${far.covered} covered, ${(far.held / 1e6).toFixed(1)}M faces${far.whole ? '' : ', not whole'})` : '')

async function captureShots(page: Page, shots: readonly Shot[], { outDir, defaultHour = 11, defaultRain = 0, defaultFog = 0, evaluate = null }: CaptureOptions): Promise<ShotResult[]> {
  if (outDir) mkdirSync(outDir, { recursive: true })
  const results: ShotResult[] = []
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i]
    const name = shot.name ?? `shot_${String(i + 1).padStart(2, '0')}`
    const target = resolveShotPose(shot)
    const outFile = shot.out ? expandHome(shot.out)! : join(outDir ?? '/tmp/vw-live-snaps', `${name}.png`)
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
      e.scale = 0.25
      globalThis.__vwSnapJumped = performance.now()
      globalThis.__vwSnapAsked = false
      globalThis.__vwSnapReadySince = 0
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

    // Wait for sectors & sun maps to settle at the new camera position.
    const settled = await page.waitForFunction(() => {
      const e = globalThis.engine, s = e?.world?.stats
      if (!s) return false
      // The world hears of a jump a few frames late: until it has asked for something, or has had time to, it is still
      // content with the last place and draws this one from its coarse cells.
      const quiet = s.wanted === 0 && s.stale === 0
      if (!quiet) globalThis.__vwSnapAsked = true
      if (!globalThis.__vwSnapAsked && performance.now() - globalThis.__vwSnapJumped < 3000) return false
      const farReady = !e.far || (e.far.whole && e.far.stats.coming === 0)
      const ok = s.wanted === 0 && s.stale === 0 && s.ready > 0 && !e.settling && e.march!.sun.undrawn === 0 && e.march!.sun.spoiled === 0 && farReady // (what draws a world is a march)
      const now = performance.now()
      if (!ok) { globalThis.__vwSnapReadySince = 0; return false }
      globalThis.__vwSnapReadySince ||= now
      return now - globalThis.__vwSnapReadySince >= 250
    }, null, { timeout: target.timeoutMs }).then(() => true).catch(() => false)

    // Switch back to native scale=1 and let TAA + GI + ReSTIR + sun settle cleanly for `settleFrames` frames.
    await page.evaluate(async ({ frames, fov }) => {
      const e = globalThis.engine
      e.scale = 1
      // (The page sets its own once it has started, over that of the first shot.)
      if (fov !== null && Number.isFinite(fov)) e.fov = fov
      e.taa?.reset?.()
      e.gi?.reset?.()
      e.restir?.reset?.()
      const pass = async (n: number) => { for (let k = 0; k < n; k++) await new Promise<void>((r) => requestAnimationFrame(() => r())) }
      await pass(frames)
      // At full size a distant tower asks for finer faces than the small picture did: they come now, and dissolve in over
      // a quarter of a second (far.ts). Taken before that, a skyline is full of holes.
      const by = performance.now() + 20_000
      for (let still = 0; e.far && still < 30 && performance.now() < by; still++) {
        await pass(1)
        if (!e.far.whole || e.far.stats.coming !== 0) still = -1
      }
    }, { frames: target.settleFrames, fov: target.fov })

    const buf = await shotBuffer(page, { requireCanvas: true })
    writeFileSync(outFile, buf)
    const ms = Date.now() - t0
    // (Which skyline this is: how many tiles past the reach the march still drew as coarse cells, and how full the far model is.)
    const far = await page.evaluate(() => { const f = globalThis.engine?.far; return f ? { cells: f.stats.cells, covered: f.stats.covered, held: Math.round(f.stats.held), whole: f.whole } : null })
    if (evaluate) {
      const said = await page.evaluate(async (src) => { try { return await new Function('engine', `return (${src})`)(globalThis.engine) } catch (e) { return `failed: ${(e as Error | null)?.message ?? e}` } }, evaluate)
      console.log(`  ${name} says ${JSON.stringify(said)}`)
    }
    results.push({ name, out: outFile, bytes: buf.length, ms, settled, far })
  }
  return results
}

/** Taken for a request as this file's own client writes it: only a person's hand-made one can be another, and it is their own daemon. */
function readJsonBody(req: IncomingMessage) {
  return new Promise<DaemonRequest>((res, rej) => {
    const chunks: Buffer[] = []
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
  const back = await turn({ maxMs: 7_200_000 } as TurnOptions)
  const browser = await launchChrome() as Browser
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  await context.addInitScript((setup) => {
    localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false }))
  }, quality)
  await mirrorPage(context)
  const page = await context.newPage()
  const errors: string[] = []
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
  const serialized = (fn: () => Promise<void>) => {
    const run = lock.then(fn, fn)
    lock = run.then(() => {}, () => {})
    return run
  }

  const sendJson = (res: ServerResponse, status: number, obj: object) => {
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
        const rulesUrl = body.url ?? `/__vw-live/rules.bin?t=${Date.now()}`
        const wait = body.wait !== false
        const timeoutMs = Number(body.timeoutMs ?? 12_000)
        const result = await page.evaluate(
          ({ url, wait, timeoutMs }) => (globalThis.engine.reloadRules as ReloadRules)(url, { wait, timeoutMs }),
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
        let reload: { kind: string; ms: number } | null = null
        if (body.reloadPage) {
          const t0 = Date.now()
          await page.reload()
          await waitPageBoot(page)
          reload = { kind: 'page', ms: Date.now() - t0 }
        } else if (body.reloadRules) {
          const rulesUrl = typeof body.reloadRules === 'string' ? body.reloadRules : `/__vw-live/rules.bin?t=${Date.now()}`
          reload = {
            kind: 'rules',
            ...(await page.evaluate((url) => (globalThis.engine.reloadRules as ReloadRules)(url, { wait: true }), rulesUrl)),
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
    const addr = server.address() as AddressInfo // it listens on a port
    console.log(`live-snap daemon: control API at http://127.0.0.1:${addr.port}`)
  })
}

function loadShotsFromArgs(): Shot[] {
  const shotsFile = expandHome(arg('shots', null))
  if (shotsFile) {
    // The person's own file, taken for the schema above.
    const parsed: Shot[] | { shots?: Shot[] } = JSON.parse(readFileSync(shotsFile, 'utf8'))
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

/** Asks the daemon (`runDaemon`), which answers as `DaemonAnswer` says. */
async function postJson(url: string, payload: DaemonRequest) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  const json: DaemonAnswer = text ? JSON.parse(text) : {}
  if (!res.ok || json.ok === false) throw new Error(json.error ?? `HTTP ${res.status}: ${text}`)
  return json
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
    console.log(`Usage: node engine/sf/live-snap.ts <daemon|snap|reload-rules|reload-page|eval|close> [options]`)
    process.exit(cmd === 'help' ? 0 : 2)
  }

  const shots = loadShotsFromArgs()
  const outDir = expandHome(arg('out', null))
  if (daemonUrl) {
    const res = await postJson(`${daemonUrl}/snap`, {
      shots,
      outDir,
      reloadRules: has('--reload-rules'),
      reloadPage: has('--reload-page'),
      ...(arg('hour', null) !== null ? { hour: Number(arg('hour')) } : {}),
      ...(arg('rain', null) !== null ? { rain: Number(arg('rain')) } : {}),
      ...(arg('fog', null) !== null ? { fog: Number(arg('fog')) } : {}),
    })
    // (`postJson` has thrown where the daemon refused, and what it did not refuse has its shots and their time.)
    if (res.reload) console.log(`live-snap: reloaded (${res.reload.kind}) in ${res.reload.ms} ms`)
    for (const s of res.shots!) {
      console.log(`  ${s.name}  ${(s.ms / 1000).toFixed(2)} s  ${s.settled ? 'settled' : 'timeout'}  -> ${s.out}${farLine(s)}`)
    }
    console.log(`live-snap: ${res.shots!.length} shot(s) in ${(res.totalMs! / 1000).toFixed(2)} s`)
    return
  }

function makeCoarseOverlayHandler(distDir: string, coarsePath: string, farOverlay: FarOverlay) {
  const coarseJsonPath = join(coarsePath, 'coarse.json')
  if (!existsSync(coarseJsonPath)) {
    throw new Error(`live-snap: --coarse directory missing coarse.json: ${coarsePath}`)
  }
  const coarseListing: { levels?: ReleaseLevel[] } = JSON.parse(readFileSync(coarseJsonPath, 'utf8'))
  const byLevel = new Map((coarseListing.levels ?? []).map((l) => [l.level, l] as const))
  const pointerPath = join(distDir, 'sf', 'current.json')
  if (!existsSync(pointerPath)) {
    throw new Error(`live-snap: --coarse requires ${pointerPath}`)
  }
  const pointer: { manifest?: string; release?: string } | null = JSON.parse(readFileSync(pointerPath, 'utf8'))
  if (!pointer?.manifest) throw new Error(`live-snap: invalid pointer in ${pointerPath}`)
  const manifestRel = `sf/${pointer.manifest}`
  const releasePrefix = `${dirname(manifestRel)}/`
  const manifestPath = join(distDir, manifestRel)
  const manifest: { levels?: ReleaseLevel[]; far?: unknown } = JSON.parse(readFileSync(manifestPath, 'utf8'))

  let farListing = manifest.far
  if (typeof farOverlay === 'string') {
    farListing = JSON.parse(readFileSync(join(farOverlay, 'far.json'), 'utf8'))
  } else if (farOverlay && typeof farOverlay === 'object' && farOverlay.listing) {
    farListing = farOverlay.listing
  }
  const mergedLevels = (manifest.levels ?? []).map((l) => byLevel.get(l.level) ?? l)
  const mergedManifest = { ...manifest, ...(farListing ? { far: farListing } : {}), levels: mergedLevels }
  const manifestBody = Buffer.from(JSON.stringify(mergedManifest))
  const newRelease = createHash('sha256').update(manifestBody).digest('hex')
  const pointerBody = Buffer.from(JSON.stringify({ ...pointer, release: newRelease }))

  /** Answers what it says it has (true), and leaves the rest to the overlay. */
  return (req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? '/', 'http://x')
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '')
    if (rel === 'sf/current.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': pointerBody.length })
      res.end(pointerBody)
      return true
    }
    if (rel === manifestRel) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': manifestBody.length })
      res.end(manifestBody)
      return true
    }
    if (rel.startsWith(releasePrefix)) {
      const subRel = rel.slice(releasePrefix.length)
      if (!subRel.includes('..') && /^tiles\/[12]\/[^/]+\.bay$/.test(subRel)) {
        const onDisk = join(coarsePath, subRel)
        if (existsSync(onDisk) && statSync(onDisk).isFile()) {
          const body = readFileSync(onDisk)
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': body.length })
          res.end(body)
          return true
        }
      }
    }
    if (rel === 'sf/index.html') {
      // Let `sf-overlay.mjs` assemble the live HTML, then update `realm.pinned.release` to match our combined manifest.
      const origWriteHead = res.writeHead.bind(res)
      const origEnd = res.end.bind(res)
      let savedStatus = 200
      let savedHeaders: OutgoingHttpHeaders = {}
      // Node lets both be called in more ways than these. The overlay calls them in these: a status with a record of
      // headers, then a whole body.
      ;(res.writeHead as (status: number, headers?: OutgoingHttpHeaders) => ServerResponse) = (status, headers) => {
        savedStatus = status
        savedHeaders = headers && typeof headers === 'object' ? { ...headers } : {}
        return res
      }
      ;(res.end as (chunk: string | Uint8Array, encoding: BufferEncoding, cb?: () => void) => ServerResponse) = (chunk, encoding, cb) => {
        if (savedStatus === 200 && chunk) {
          const html = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          const updated = html.replace(
            /(<script\s+type="application\/json"\s+id="realm">)([\s\S]*?)(<\/script>)/,
            (_, open: string, jsonText: string, close: string) => {
              try {
                const realm: { pinned?: { release?: string } } = JSON.parse(jsonText)
                if (realm.pinned?.release) realm.pinned.release = newRelease
                return `${open}${JSON.stringify(realm).replace(/</g, '\\u003c')}${close}`
              } catch {
                return `${open}${jsonText}${close}`
              }
            },
          )
          const body = Buffer.from(updated, 'utf8')
          savedHeaders['Content-Length'] = body.length
          origWriteHead(savedStatus, savedHeaders)
          return origEnd(body, cb)
        }
        origWriteHead(savedStatus, savedHeaders)
        return origEnd(chunk, encoding, cb)
      }
      return false
    }
    return false
  }
}

  // Standalone one-shot mode using `sf-overlay.mjs` directly (skips `sf/build.ts` completely!)
  const distDir = expandHome(arg('dist', process.env.ENGINE_SF_DIST ?? join(ENGINE_DIR, 'dist-sf')))! // (an empty ENGINE_SF_DIST is no folder, and fails below)
  const housesPath = expandHome(arg('houses', null))
  const farPath = expandHome(arg('far', null))
  const coarsePath = expandHome(arg('coarse', null))
  const traitsPath = expandHome(arg('traits', null))
  const width = Number(arg('width', '1600'))
  const height = Number(arg('height', '900'))
  const quality = arg('quality', 'high')
  const defaultHour = Number(arg('hour', '11'))
  const defaultRain = Number(arg('rain', '0'))
  const defaultFog = Number(arg('fog', '0'))
  if (farPath && !existsSync(join(farPath, 'far.json'))) {
    throw new Error(`live-snap: --far directory missing far.json: ${farPath}`)
  }
  const farOverlay: FarOverlay = farPath
    ? farPath
    : housesPath
      ? await bakeHouseFar({ houses: housesPath, release: distDir, wasmPath: join(ENGINE_DIR, 'page', 'core.wasm') })
      : null
  const extraHandler = coarsePath ? makeCoarseOverlayHandler(distDir, coarsePath, farOverlay) : null
  const site = await overlay(distDir, ENGINE_DIR, { port: 0, houses: housesPath, traits: traitsPath, far: farOverlay, extraHandler })
  const firstPose = resolveShotPose(shots[0])
  const bootUrl = buildBootUrl(`${site.url}/sf/index.html`, {
    quality,
    hour: firstPose.hour ?? defaultHour,
    rain: firstPose.rain ?? defaultRain,
    at: `${firstPose.x},${firstPose.y},${firstPose.z}`,
    look: `${(firstPose.yaw * 180) / Math.PI},${(firstPose.pitch * 180) / Math.PI}`,
    packs: farOverlay ? 0 : null,
  })
  let back = () => {}, browser: Browser | undefined
  try {
    back = await turn({ maxMs: Math.max(600_000, shots.length * 60_000) } as TurnOptions)
    browser = await launchChrome() as Browser
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    await context.addInitScript((setup) => {
      localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false }))
    }, quality)
    await mirrorPage(context)
    const page = await context.newPage()
    page.on('pageerror', (e) => console.error('live-snap pageerror:', e.message.slice(0, 300)))
    // Without this a shader that does not compile said only that the page failed.
    page.on('console', (m) => { if (m.type() === 'error') console.error('live-snap console:', m.text().slice(0, 1200)) })
    const t0 = Date.now()
    await page.goto(bootUrl)
    await waitPageBoot(page)
    console.log(`live-snap: booted overlay in ${((Date.now() - t0) / 1000).toFixed(1)} s (${site.dist})`)
    const results = await captureShots(page, shots, { outDir, defaultHour, defaultRain, defaultFog, evaluate: arg('eval', null) })
    for (const s of results) {
      console.log(`  ${s.name}  ${(s.ms / 1000).toFixed(2)} s  ${s.settled ? 'settled' : 'timeout'}  -> ${s.out}${farLine(s)}`)
    }
  } finally {
    await browser?.close().catch(() => {})
    back()
    site.stop()
  }
}

if (cmd === 'daemon') await runDaemon()
else await runClientOrStandalone()
