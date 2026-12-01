#!/usr/bin/env node
// Deterministic issue & play-session replayer (#64).
// Loads a saved feedback or session bundle from ~/.village/engine/inbox/ into real Chrome with WebGPU,
// restores world settings & recorded edits, captures the exact visual view + pick target, and replays
// physics/input and traffic windows to confirm whether reported bugs or anomalies reproduce.
//
//   node replay.mjs <bundle.json> [--out DIR] [--url http://127.0.0.1:port] [--dist dist-sf] [--headed]
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, chrome, here, serve, still } from './test/kit.mjs'
import { plain } from './player/serve.mjs'
import { classifyFeedback } from './scan.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fmtMb = (bytes) => (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? `${(bytes / 1048576).toFixed(1)} MB` : '0 MB')

/** Extracts the `unclean_exit` anomaly & breadcrumb from a feedback or session bundle, or null. */
export function readUncleanExit(bundle) {
  const anomalies = Array.isArray(bundle?.anomalies) ? bundle.anomalies : []
  const anomaly = anomalies.find((a) => a?.kind === 'unclean_exit') ?? null
  const breadcrumb = anomaly?.detail?.breadcrumb ?? bundle?.previousCrash ?? null
  if (!anomaly && !breadcrumb) return null
  return {
    summary: anomaly?.summary ?? null,
    ageMs: anomaly?.detail?.ageMs ?? null,
    where: anomaly?.where ?? null,
    breadcrumb,
  }
}

/** Formats an `unclean_exit` crash breadcrumb into readable lines for the lead's CLI tools. */
export function formatUncleanExit(unclean) {
  if (!unclean?.breadcrumb) return []
  const b = unclean.breadcrumb
  const lines = []
  lines.push(`  unclean_exit: ${unclean.summary || `prev=${b.sessionId}`}`)
  lines.push(`    session:  ${b.sessionId} · release=${b.release ?? 'none'} · uptime=${b.uptimeS}s · heartbeats=${b.seq ?? '?'} · at=${b.at ? new Date(b.at).toISOString() : '?'}`)
  lines.push(`    where:    mode=${b.mode} · pos=[${(b.pos || []).join(', ')}]m${b.street ? ` · street="${b.street}"` : ''} · ui=${JSON.stringify(b.ui || {})}`)
  if (b.perf) lines.push(`    perf:     frame=${b.perf.frameMs}ms · gpu=${b.perf.gpuMs}ms · scale=${b.perf.scale} · graphics=${b.perf.graphics}`)
  if (b.counts) lines.push(`    counts:   bodies=${b.counts.bodies} debris=${b.counts.debris} loose=${b.counts.loose} fires=${b.counts.fires} smokeGrids=${b.counts.smokeGrids}(${b.counts.smokeCells} cells) cars=${b.counts.cars} blasts=${b.counts.blasts}`)
  if (b.memory) {
    const m = b.memory
    const makers = Array.isArray(m.makerWasm) ? m.makerWasm.map(fmtMb).join(', ') : ''
    const heap = m.jsHeap ? ` · jsHeap=${fmtMb(m.jsHeap.used)}/${fmtMb(m.jsHeap.limit)}` : ''
    const gpu = m.gpu ? ` · gpu=${fmtMb(m.gpu.totalBytes)} (buf=${fmtMb(m.gpu.bufBytes)}/${m.gpu.bufs}, tex=${fmtMb(m.gpu.texBytes)}/${m.gpu.texs}, peak=${fmtMb(m.gpu.peakBytes)})` : ''
    lines.push(`    memory:   wasm=${fmtMb(m.totalWasm)} (page=${fmtMb(m.pageWasm)}, mover=${fmtMb(m.moverWasm)}, makers=[${makers}])${heap}${gpu}`)
  }
  if (Array.isArray(b.events) && b.events.length) {
    lines.push(`    events (${b.events.length}):`)
    for (const ev of b.events.slice(-10)) {
      lines.push(`      +${ev.t}ms ${ev.kind}${ev.data ? ` ${JSON.stringify(ev.data)}` : ''}`)
    }
  }
  return lines
}

/**
 * Translates a keyframe's recorded keyboard `held` codes + touch `stick` vector + ride speed into
 * the set of engine input keys to hold while re-driving the frame.
 */
export function keysForKeyframe(kf) {
  const keys = new Set(Array.isArray(kf?.input?.held) ? kf.input.held : [])
  const stick = Array.isArray(kf?.input?.stick) ? kf.input.stick : null
  if (stick && stick.length >= 2) {
    const [sx, sy] = stick
    if (sy < -0.2) keys.add('KeyW')
    else if (sy > 0.25) keys.add('KeyS')
    if (sx < -0.25) keys.add('KeyA')
    else if (sx > 0.25) keys.add('KeyD')
  }
  if (kf?.mode === 'riding' && (kf?.ride?.kmh ?? 0) > 105 && keys.has('KeyW')) {
    keys.add('ShiftLeft')
  }
  return keys
}

/**
 * Re-drives a Report JSON's recorded keyframes, mode transitions (`flying`/`foot`/`riding`),
 * inputs (`held` + touch `stick`), rides, timed world edits/blasts, and crashes on a live page.
 * Shared by `replay.mjs` and `test/replay-session.mjs` (#255).
 */
export async function replayKeyframes(page, bundle, options = {}) {
  const keyframes = Array.isArray(bundle?.keyframes) ? bundle.keyframes : []
  const allEdits = Array.isArray(bundle?.edits) ? bundle.edits : []
  const allEvents = Array.isArray(bundle?.events) ? bundle.events : []
  const settings = bundle?.meta?.settings || {}
  const maxFrames = Number(options.maxFrames ?? keyframes.length)
  const speed = Math.max(0.25, Number(options.speed ?? 1))
  const windowKfs = maxFrames < keyframes.length ? keyframes.slice(-maxFrames) : keyframes

  // Apply recorded environment settings (hour, rain, fog, graphics, scale)
  await page.evaluate((s) => {
    const e = globalThis.engine
    if (!e) return
    if (typeof s.hour === 'number') e.hour = s.hour
    if (typeof s.rain === 'number') e.rain = s.rain
    if (typeof s.fog === 'number') e.fog = s.fog
    if (typeof s.graphics === 'string' && e.graphics) e.graphics.preset = s.graphics
  }, settings).catch(() => {})

  // Split edits into pre-window (applied before keyframe 0) and in-window (applied at their recorded timestamp)
  const lastResetIdx = allEdits.map((e) => e.op).lastIndexOf('reset')
  const activeEdits = lastResetIdx >= 0 ? allEdits.slice(lastResetIdx + 1) : allEdits
  const firstT = windowKfs[0]?.t ?? 0
  const preEdits = windowKfs.length ? activeEdits.filter((ed) => typeof ed.t === 'number' && ed.t < firstT) : activeEdits
  const timedEdits = windowKfs.length
    ? activeEdits.filter((ed) => typeof ed.t !== 'number' || ed.t >= firstT).sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
    : []

  if (preEdits.length) {
    await page.evaluate((edits) => {
      const e = globalThis.engine
      if (!e) return
      if (e.recorder) e.recorder.enabled = false
      for (const ed of edits) e.replayEdit?.(ed)
      if (e.recorder) e.recorder.enabled = true
    }, preEdits).catch(() => {})
    await sleep(500)
  }

  // Recorded crash events in the keyframe window so high-speed bumps can be reproduced where traffic differed.
  const timedCrashes = allEvents
    .filter((ev) => ev?.kind === 'crash' && typeof ev.t === 'number' && ev.t >= firstT)
    .sort((a, b) => a.t - b.t)

  const modeCounts = { flying: 0, foot: 0, riding: 0 }
  let editsReplayed = preEdits.length
  let blastsReplayed = preEdits.filter((ed) => ed.op === 'strike' || ed.op === 'cut').length
  let crashesReplayed = 0
  let editCursor = 0
  let crashCursor = 0
  let curMode = null
  const heldNow = new Set()

  const ensureMode = async (kf) => {
    const mode = kf.mode || 'flying'
    if (mode === curMode) {
      // If riding and car drifted very far (> 35 m) from recorded ride position, re-sync to recorded track.
      if (mode === 'riding' && kf.ride?.at) {
        await page.evaluate(({ at, rot }) => {
          const e = globalThis.engine, car = e?.alive?.riding
          if (!car?.alive) return
          const w = e.alive.where(car)
          if (!w) return
          if (Math.hypot(w.at[0] - at[0], w.at[2] - at[2]) > 350) {
            const gy = Math.round(e.ground(at[0] / 10, at[2] / 10) * 10)
            const y = gy > -25 ? Math.max(at[1], gy + 6) : at[1]
            e.alive.place(car, [at[0], y, at[2]], rot ?? [0, 0, 0, 1])
          }
        }, { at: kf.ride.at, rot: kf.ride.rot }).catch(() => {})
      }
      return
    }
    curMode = mode
    await page.evaluate(async (kf) => {
      const e = globalThis.engine
      if (!e) return
      if (e.map?.open) e.map.toggle(false)
      if (kf.mode === 'riding') {
        const at = kf.ride?.at ?? [kf.pose[0] * 10, kf.pose[1] * 10, kf.pose[2] * 10]
        const gy = Math.round(e.ground(at[0] / 10, at[2] / 10) * 10)
        const sy = gy > -25 ? Math.max(at[1], gy + 6) : at[1]
        if (e.alive.riding) e.alive.mount(null)
        e.me.walk(false)
        Object.assign(e.pose, { x: at[0] / 10, y: sy / 10 + 3, z: at[2] / 10, yaw: kf.pose[3] ?? 0, pitch: kf.pose[4] ?? 0 })
        e.me.walk(true)
        await new Promise((r) => setTimeout(r, 450))
        const car = await e.alive.spawn(e.fineCar([Math.round(at[0]), Math.round(sy), Math.round(at[2])]))
        if (car?.alive) {
          if (Array.isArray(kf.ride?.rot) && kf.ride.rot.length === 4) {
            e.alive.place(car, [at[0], sy + 2, at[2]], kf.ride.rot)
          }
          await new Promise((r) => setTimeout(r, 250))
          e.alive.mount(car)
        }
      } else if (kf.mode === 'foot') {
        if (e.alive.riding) e.alive.mount(null)
        const at = kf.foot?.at
        e.me.walk(false)
        if (at) {
          Object.assign(e.pose, { x: at[0] / 10, y: (at[1] + 16.5) / 10, z: at[2] / 10, yaw: kf.pose[3] ?? 0, pitch: kf.pose[4] ?? 0 })
        } else {
          Object.assign(e.pose, { x: kf.pose[0], y: kf.pose[1], z: kf.pose[2], yaw: kf.pose[3] ?? 0, pitch: kf.pose[4] ?? 0 })
        }
        e.me.walk(true)
      } else {
        if (e.alive.riding) e.alive.mount(null)
        if (e.me.on) e.me.walk(false)
        Object.assign(e.pose, { x: kf.pose[0], y: kf.pose[1], z: kf.pose[2], yaw: kf.pose[3] ?? 0, pitch: kf.pose[4] ?? 0 })
      }
    }, kf).catch(() => {})
    await sleep(300)
  }

  for (let i = 0; i < windowKfs.length; i++) {
    const kf = windowKfs[i]
    const next = windowKfs[i + 1]
    const mode = kf.mode || 'flying'
    modeCounts[mode] = (modeCounts[mode] ?? 0) + 1
    options.onKeyframe?.(i, kf)

    await ensureMode(kf)

    // Apply any recorded edits/blasts whose timestamp arrived by this keyframe
    const dueEdits = []
    while (editCursor < timedEdits.length && (timedEdits[editCursor].t ?? firstT) <= kf.t) {
      dueEdits.push(timedEdits[editCursor++])
    }
    if (dueEdits.length) {
      await page.evaluate((edits) => {
        const e = globalThis.engine
        if (!e) return
        for (const ed of edits) e.replayEdit?.(ed)
      }, dueEdits).catch(() => {})
      editsReplayed += dueEdits.length
      blastsReplayed += dueEdits.filter((ed) => ed.op === 'strike' || ed.op === 'cut').length
    }

    // Reproduce recorded crash events when driving (spawns a car directly ahead if none was struck)
    while (crashCursor < timedCrashes.length && timedCrashes[crashCursor].t <= kf.t) {
      crashCursor++
      if (mode === 'riding' && crashesReplayed < 4) {
        crashesReplayed++
        await page.evaluate(async () => {
          const e = globalThis.engine, car = e?.alive?.riding
          if (!car?.alive) return
          const w = e.alive.where(car)
          if (!w) return
          const bx = Math.round(w.at[0] + w.front[0] * 140), bz = Math.round(w.at[2] + w.front[2] * 140)
          const by = Math.round(e.ground(bx / 10, bz / 10) * 10) + 5
          if (by > -25) await e.alive.spawn(e.fineCar([bx, by, bz])).catch(() => {})
        }).catch(() => {})
      }
    }

    const wantKeys = keysForKeyframe(kf)
    const toRelease = [...heldNow].filter((k) => !wantKeys.has(k))
    const toPress = [...wantKeys].filter((k) => !heldNow.has(k))
    for (const k of toRelease) heldNow.delete(k)
    for (const k of toPress) heldNow.add(k)

    await page.evaluate(({ toRelease, toPress, pose, mode }) => {
      const e = globalThis.engine
      if (!e) return
      for (const k of toRelease) e.input.hold(k, false)
      for (const k of toPress) e.input.hold(k, true)
      if (mode === 'flying' && Array.isArray(pose) && pose.length >= 5) {
        Object.assign(e.pose, { x: pose[0], y: pose[1], z: pose[2], yaw: pose[3], pitch: pose[4] })
      } else if (Array.isArray(pose) && pose.length >= 5) {
        e.pose.yaw = pose[3]
        e.pose.pitch = pose[4]
      }
    }, { toRelease, toPress, pose: kf.pose, mode }).catch(() => {})

    const rawMs = next ? Math.max(40, Math.min(350, next.t - kf.t)) : 200
    await sleep(Math.max(30, Math.round(rawMs / speed)))
  }

  // Apply any trailing edits after the final keyframe
  if (editCursor < timedEdits.length) {
    const rest = timedEdits.slice(editCursor)
    await page.evaluate((edits) => {
      const e = globalThis.engine
      for (const ed of edits) e?.replayEdit?.(ed)
    }, rest).catch(() => {})
    editsReplayed += rest.length
    blastsReplayed += rest.filter((ed) => ed.op === 'strike' || ed.op === 'cut').length
  }

  // Release all held inputs
  if (heldNow.size) {
    await page.evaluate((keys) => { for (const k of keys) globalThis.engine?.input?.hold?.(k, false) }, [...heldNow]).catch(() => {})
    heldNow.clear()
  }

  return {
    replayedFrames: windowKfs.length,
    modeCounts,
    editsReplayed,
    blastsReplayed,
    crashesReplayed,
  }
}

/**
 * Re-drives an `unclean_exit` crash breadcrumb (`previousCrash`: position, mode, graphics/scale,
 * recent event ring, UI state, and counts) on a live page (#255).
 */
export async function replayUncleanExit(page, unclean, options = {}) {
  const b = unclean?.breadcrumb
  if (!b) return { replayed: false, eventsReplayed: 0 }

  const pos = Array.isArray(b.pos) && b.pos.length === 3 ? b.pos : [52136, 30, 66351]
  const mode = b.mode || 'foot'

  // 1. Apply crash breadcrumb's graphics/scale and move to its position & mode.
  await page.evaluate(async ({ pos, mode, perf }) => {
    const e = globalThis.engine
    if (!e) return
    if (perf?.graphics && e.graphics) e.graphics.preset = perf.graphics
    if (typeof perf?.scale === 'number' && perf.scale >= 0.3 && perf.scale <= 1.0 && e.graphics) {
      e.graphics.resolution = { scale: perf.scale }
    }
    if (e.alive.riding) e.alive.mount(null)
    if (e.me.on) e.me.walk(false)
    const gy = e.ground(pos[0], pos[2])
    const y = gy > -2.5 ? Math.max(pos[1], gy + 2) : pos[1]
    Object.assign(e.pose, { x: pos[0], y, z: pos[2], yaw: 0, pitch: -0.05 })
    if (mode === 'foot') {
      e.me.walk(true)
    } else if (mode === 'riding') {
      e.me.walk(true)
      await new Promise((r) => setTimeout(r, 500))
      const cx = Math.round(pos[0] * 10), cz = Math.round(pos[2] * 10)
      const cy = Math.round(e.ground(pos[0], pos[2]) * 10) + 5
      const car = await e.alive.spawn(e.fineCar([cx, cy > -20 ? cy : Math.round(pos[1] * 10), cz]))
      if (car?.alive) e.alive.mount(car)
    }
  }, { pos, mode, perf: b.perf ?? null }).catch(() => {})
  await sleep(1200)

  // 2. Replay the crash breadcrumb's recorded event sequence.
  const evs = Array.isArray(b.events) ? b.events : []
  let replayedEvents = 0
  let sawBlast = false

  for (const ev of evs) {
    if (!ev?.kind) continue
    options.onEvent?.(ev)
    replayedEvents++
    if (ev.kind === 'mount') {
      await page.evaluate(async () => {
        const e = globalThis.engine
        if (!e || e.alive.riding) return
        const cx = Math.round(e.pose.x * 10), cz = Math.round(e.pose.z * 10)
        const cy = Math.round(e.ground(e.pose.x, e.pose.z) * 10) + 5
        const car = await e.alive.spawn(e.fineCar([cx, cy > -20 ? cy : Math.round(e.pose.y * 10), cz]))
        if (car?.alive) e.alive.mount(car)
      }).catch(() => {})
      await sleep(500)
    } else if (ev.kind === 'dismount') {
      await page.evaluate(() => { if (globalThis.engine?.alive?.riding) globalThis.engine.alive.mount(null) }).catch(() => {})
      await sleep(300)
    } else if (ev.kind === 'blast') {
      sawBlast = true
      await page.evaluate(async () => {
        const e = globalThis.engine
        if (!e) return
        if (e.alive.riding) e.alive.mount(null)
        for (let k = 0; k < 12; k++) {
          e.pose.yaw = (k * Math.PI * 2) / 12
          e.pose.pitch = 0.1
          const hit = await e.pick(0, 0).catch(() => null)
          if (hit && hit.t > 50 && hit.t < 420) break
        }
        e.pickTool(9)
        e.input.use()
      }).catch(() => {})
      await sleep(900)
    } else if (ev.kind === 'crash') {
      await page.evaluate(async () => {
        const e = globalThis.engine
        if (!e) return
        if (!e.alive.riding) {
          const cx = Math.round(e.pose.x * 10), cz = Math.round(e.pose.z * 10)
          const cy = Math.round(e.ground(e.pose.x, e.pose.z) * 10) + 5
          const car = await e.alive.spawn(e.fineCar([cx, cy > -20 ? cy : 200, cz]))
          if (car?.alive) e.alive.mount(car)
        }
        const car = e.alive.riding
        if (car?.alive) {
          const w = e.alive.where(car)
          if (w) {
            const bx = Math.round(w.at[0] + w.front[0] * 180), bz = Math.round(w.at[2] + w.front[2] * 180)
            const by = Math.round(e.ground(bx / 10, bz / 10) * 10) + 5
            if (by > -25) await e.alive.spawn(e.fineCar([bx, by, bz])).catch(() => {})
          }
          e.input.hold('KeyW', true)
          e.input.hold('ShiftLeft', true)
        }
      }).catch(() => {})
      await sleep(2200)
      await page.evaluate(() => {
        globalThis.engine?.input?.hold?.('KeyW', false)
        globalThis.engine?.input?.hold?.('ShiftLeft', false)
      }).catch(() => {})
    } else if (ev.kind === 'settings_opened') {
      await page.evaluate(() => globalThis.engine?.realmControls?.fold?.(false)).catch(() => {})
      await sleep(700)
    } else if (ev.kind === 'settings_closed') {
      await page.evaluate(() => globalThis.engine?.realmControls?.fold?.(true)).catch(() => {})
      await sleep(400)
    } else if (ev.kind === 'map_opened') {
      await page.evaluate(() => globalThis.engine?.map?.toggle?.(true)).catch(() => {})
      await sleep(1000)
      await page.evaluate(() => globalThis.engine?.map?.toggle?.(false)).catch(() => {})
      await sleep(400)
    } else if (ev.kind === 'graphics_changed') {
      const nextPreset = typeof ev.data?.preset === 'string' ? ev.data.preset : 'medium'
      await page.evaluate((p) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.preset = p }, nextPreset).catch(() => {})
      await sleep(600)
      await page.evaluate((p) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.preset = p }, b.perf?.graphics || 'high').catch(() => {})
      await sleep(600)
    } else if (ev.kind === 'scale_changed') {
      const sc = typeof ev.data?.scale === 'number' ? ev.data.scale : 0.6
      await page.evaluate((s) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { scale: s } }, sc).catch(() => {})
      await sleep(450)
    }
  }

  // 3. Honor breadcrumb counts.blasts if blasts occurred before the 20-event ring window.
  if (!sawBlast && (b.counts?.blasts ?? 0) > 0) {
    const n = Math.min(3, b.counts.blasts)
    for (let i = 0; i < n; i++) {
      await page.evaluate(() => { const e = globalThis.engine; if (e) { e.pickTool(9); e.input.use() } }).catch(() => {})
      await sleep(700)
    }
  }

  // 4. Restore final UI state recorded in the crash breadcrumb (settings / map open at crash time).
  if (b.ui?.settings) {
    await page.evaluate(() => globalThis.engine?.realmControls?.fold?.(false)).catch(() => {})
    await sleep(900)
    await page.evaluate(() => globalThis.engine?.realmControls?.fold?.(true)).catch(() => {})
  }
  if (b.ui?.map) {
    await page.evaluate(() => globalThis.engine?.map?.toggle?.(true)).catch(() => {})
    await sleep(900)
    await page.evaluate(() => globalThis.engine?.map?.toggle?.(false)).catch(() => {})
  }
  await page.evaluate(() => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { auto: true } }).catch(() => {})

  return { replayed: true, eventsReplayed: replayedEvents, pos, mode, ui: b.ui ?? {} }
}

/**
 * Replays a saved feedback or session bundle against the live engine in headless Chrome.
 * Can be called programmatically (e.g. from test/telemetry.mjs or playtest.mjs) or via CLI.
 */
export async function replayBundle(bundlePath, options = {}) {
  const absBundle = resolve(bundlePath)
  const bundle = JSON.parse(readFileSync(absBundle, 'utf8'))
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-replay-${bundle.id || Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  // Copy original screenshot beside replay output when present
  const origShotSrc = bundle.screenshotFile ? join(dirname(absBundle), bundle.screenshotFile) : null
  let originalScreenshot = null
  if (origShotSrc && existsSync(origShotSrc)) {
    const ext = extname(origShotSrc) || '.jpg'
    originalScreenshot = join(outDir, `original${ext}`)
    copyFileSync(origShotSrc, originalScreenshot)
  }

  const meta = bundle.meta || {}
  const useSf = Boolean(options.dist || (meta.localRealm === 'sf' && existsSync(join(here, 'dist-sf', 'sf', 'index.html'))))
  const distDir = options.dist ? resolve(options.dist) : join(here, 'dist-sf')

  let server = null
  let baseUrl = options.url || ''
  if (!baseUrl) {
    if (useSf && existsSync(join(distDir, 'sf', 'index.html'))) {
      server = await plain(distDir, '127.0.0.1', 0)
      baseUrl = server.url
    } else {
      server = await serve('/dev/null')
      baseUrl = server.url
    }
  }

  const browser = options.browser || await chrome()
  const ownBrowser = !options.browser
  const viewport = Array.isArray(meta.viewport) && meta.viewport.length === 2 ? { width: Math.max(320, Math.min(1920, meta.viewport[0])), height: Math.max(240, Math.min(1200, meta.viewport[1])) } : { width: 1280, height: 720 }

  const pageErrors = []
  try {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    const page = await context.newPage()
    page.on('pageerror', (e) => pageErrors.push(e.message))

    const settings = meta.settings || {}
    const params = new URLSearchParams()
    if (!useSf) {
      params.set('fly', '0')
      if (meta.bay && !meta.localRealm) params.set('bay', '1')
    }
    if (settings.hour !== null && settings.hour !== undefined) params.set('hour', String(settings.hour))
    if (settings.rain) params.set('rain', String(settings.rain))
    if (settings.fog) params.set('fog', String(settings.fog))
    params.set('scale', String(settings.scale || 0.75))

    const targetUrl = useSf
      ? `${baseUrl}/sf/index.html?${params.toString()}`
      : `${baseUrl}/city?${params.toString()}`

    await page.goto(targetUrl)
    await page.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready > 0, null, { timeout: 90_000 })

    // If SF landing first-view is up, engage directly so pose/streetLife are live.
    if (useSf) {
      await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine?.explore, null, { timeout: 120_000 }).catch(() => {})
      await page.evaluate(() => {
        const e = globalThis.engine
        if (e.explore && e.explore.state !== 'in') void e.explore.go()
      })
      await page.waitForFunction(() => !globalThis.engine.explore || globalThis.engine.explore.state === 'in', null, { timeout: 60_000 }).catch(() => {})
    }

    // 1. Replay recorded world edits (up to last reset, then edits after)
    const allEdits = Array.isArray(bundle.edits) ? bundle.edits : []
    const lastResetIdx = allEdits.map((e) => e.op).lastIndexOf('reset')
    const editsToApply = lastResetIdx >= 0 ? allEdits.slice(lastResetIdx + 1) : allEdits
    if (editsToApply.length) {
      await page.evaluate((edits) => {
        const e = globalThis.engine
        e.recorder.enabled = false
        for (const ed of edits) e.replayEdit?.(ed)
        e.recorder.enabled = true
      }, editsToApply)
      await still(page, { limit: 45_000 }).catch(() => {})
    }

    // 2. Visual / Building view repro at the exact rendered camera eye (or fallback to unclean_exit pos / last keyframe pose)
    const uncleanExit = readUncleanExit(bundle)
    const keyframes = Array.isArray(bundle.keyframes) ? bundle.keyframes : []
    const lastKf = keyframes.at(-1) || null
    const crashPose = Array.isArray(uncleanExit?.breadcrumb?.pos) && uncleanExit.breadcrumb.pos.length === 3
      ? [uncleanExit.breadcrumb.pos[0], uncleanExit.breadcrumb.pos[1], uncleanExit.breadcrumb.pos[2], 0, -0.15, 75]
      : null
    const visualPose = (bundle.reason === 'unclean_exit' && crashPose)
      ? crashPose
      : (Array.isArray(meta.camera) && meta.camera.length >= 5 ? meta.camera : (lastKf?.pose || crashPose || null))
    if (visualPose) {
      await page.evaluate(({ pose, settings }) => {
        const e = globalThis.engine
        if (e.alive?.riding) e.alive.mount(null)
        if (e.me?.on) e.me.walk(false)
        Object.assign(e.pose, { x: pose[0], y: pose[1], z: pose[2], yaw: pose[3], pitch: pose[4] })
        if (Number.isFinite(pose[5])) e.fov = pose[5]
        if (settings.hour !== null && settings.hour !== undefined) e.hour = settings.hour
        if (typeof settings.rain === 'number') e.rain = settings.rain
        if (typeof settings.fog === 'number') e.fog = settings.fog
      }, { pose: visualPose, settings })
      // Let world.update() enqueue the sectors around the teleported eye before waiting for still().
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await still(page, { limit: 45_000 }).catch(() => {})
      await sleep(250)
    }

    const replayViewPath = join(outDir, 'replay-view.png')
    await page.screenshot({ path: replayViewPath })
    const replayPick = await page.evaluate((pin) => globalThis.engine.recorder.pickAt(pin ?? null), bundle.feedback?.pin ?? null)

    const origPick = bundle.pick || null
    const pickDeltaCells = origPick && replayPick
      ? Math.round(Math.hypot(origPick.cell[0] - replayPick.cell[0], origPick.cell[1] - replayPick.cell[1], origPick.cell[2] - replayPick.cell[2]) * 10) / 10
      : null

    // 3. Decide whether physics/input replay or traffic replay is needed
    const anomalies = Array.isArray(bundle.anomalies) ? bundle.anomalies : []
    const fbCat = bundle.feedback ? classifyFeedback(bundle.feedback.message, bundle.feedback.category) : ''
    const wantPhysics =
      fbCat === 'stuck' ||
      anomalies.some((a) => ['player_stuck', 'fell_under_ground', 'inside_solid', 'nan_state'].includes(a.kind)) ||
      keyframes.some((k) => k.mode !== 'flying' && k.input?.held?.length > 0)

    const wantTraffic =
      fbCat === 'vehicle' ||
      anomalies.some((a) => ['vehicle_overlap', 'vehicle_stuck', 'vehicle_in_solid'].includes(a.kind))

    let physicsRepro = null
    if (wantPhysics && keyframes.length >= 2) {
      // Replay up to the last 8 seconds of keyframes containing foot/riding inputs
      const endT = keyframes.at(-1).t
      const windowKfs = keyframes.filter((k) => k.t >= endT - 8000)
      const firstKf = windowKfs[0]
      if (firstKf) {
        await page.evaluate((kf) => {
          const e = globalThis.engine
          e.recorder.clear()
          if (e.alive?.riding) e.alive.mount(null)
          if (e.me?.on) e.me.walk(false)
          if (kf.foot) {
            Object.assign(e.pose, { x: kf.foot.at[0] / 10, y: (kf.foot.at[1] + 16.5) / 10, z: kf.foot.at[2] / 10, yaw: kf.pose[3], pitch: kf.pose[4] })
            e.me.walk(true)
          } else {
            Object.assign(e.pose, { x: kf.pose[0], y: kf.pose[1], z: kf.pose[2], yaw: kf.pose[3], pitch: kf.pose[4] })
            if (kf.mode === 'foot') e.me.walk(true)
          }
        }, firstKf)
        await sleep(300)

        // Step recorded inputs at their original cadence (capped to keep replay snappy)
        const heldNow = new Set()
        for (let i = 0; i < windowKfs.length; i++) {
          const kf = windowKfs[i]
          const next = windowKfs[i + 1]
          const stepMs = next ? Math.max(50, Math.min(300, next.t - kf.t)) : 200
          const wantKeys = new Set(kf.input?.held || [])
          const toRelease = [...heldNow].filter((k) => !wantKeys.has(k))
          const toPress = [...wantKeys].filter((k) => !heldNow.has(k))
          for (const k of toRelease) heldNow.delete(k)
          for (const k of toPress) heldNow.add(k)
          await page.evaluate(({ toRelease, toPress, yaw, pitch }) => {
            const e = globalThis.engine
            for (const k of toRelease) e.input.hold(k, false)
            for (const k of toPress) e.input.hold(k, true)
            e.pose.yaw = yaw
            e.pose.pitch = pitch
          }, { toRelease, toPress, yaw: kf.pose[3], pitch: kf.pose[4] })
          await sleep(stepMs)
        }
        await page.evaluate((keys) => { for (const k of keys) globalThis.engine.input.hold(k, false) }, [...heldNow])

        const physShot = join(outDir, 'replay-physics-end.png')
        await page.screenshot({ path: physShot })
        const physState = await page.evaluate(() => {
          const e = globalThis.engine
          return {
            pose: { ...e.pose },
            foot: e.me?.feet ?? null,
            anomalies: [...e.recorder.anomalies],
            summary: e.recorder.summary(),
          }
        })
        const startPos = firstKf.foot ? firstKf.foot.at : [firstKf.pose[0] * 10, firstKf.pose[1] * 10, firstKf.pose[2] * 10]
        const endPos = physState.foot ? physState.foot.at : [physState.pose.x * 10, physState.pose.y * 10, physState.pose.z * 10]
        const targetKinds = new Set(anomalies.filter((a) => ['player_stuck', 'fell_under_ground', 'inside_solid', 'nan_state'].includes(a.kind)).map((a) => a.kind))
        if (fbCat === 'stuck') targetKinds.add('player_stuck')
        const matched = physState.anomalies.filter((a) => targetKinds.size === 0 || targetKinds.has(a.kind))
        physicsRepro = {
          replayedFrames: windowKfs.length,
          displacementM: Math.round(Math.hypot(endPos[0] - startPos[0], endPos[2] - startPos[2])) / 10,
          reproduced: matched.length > 0,
          matchedAnomalies: matched,
          allAnomalies: physState.anomalies,
          screenshot: physShot,
        }
      }
    }

    let trafficRepro = null
    if (wantTraffic && keyframes.length >= 1) {
      const endT = keyframes.at(-1).t
      const firstKf = keyframes.find((k) => k.t >= endT - 6000) || keyframes[0]
      const hasStreet = await page.evaluate((kf) => {
        const e = globalThis.engine
        if (!e.street) return false
        e.recorder.clear()
        Object.assign(e.pose, { x: kf.pose[0], y: kf.pose[1], z: kf.pose[2], yaw: kf.pose[3], pitch: kf.pose[4] })
        e.street.reset()
        if (typeof kf.streetRng === 'number' && kf.streetRng !== 0) e.street.rng = kf.streetRng
        return true
      }, firstKf)
      if (hasStreet) {
        await sleep(3500)
        const trShot = join(outDir, 'replay-traffic-end.png')
        await page.screenshot({ path: trShot })
        const trState = await page.evaluate(() => ({
          anomalies: [...globalThis.engine.recorder.anomalies],
          cars: globalThis.engine.street.snapshot(globalThis.engine.pose.x * 10, globalThis.engine.pose.z * 10, 900).length,
        }))
        const vehAnom = trState.anomalies.filter((a) => ['vehicle_overlap', 'vehicle_stuck', 'vehicle_in_solid'].includes(a.kind))
        trafficRepro = {
          streetRng: firstKf.streetRng,
          carsObserved: trState.cars,
          reproduced: vehAnom.length > 0,
          anomalies: vehAnom,
          screenshot: trShot,
        }
      }
    }

    const report = {
      bundlePath: absBundle,
      bundleId: bundle.id || bundle.sessionId || null,
      feedback: bundle.feedback || null,
      uncleanExit,
      replayedAt: new Date().toISOString(),
      targetUrl,
      editsReplayed: editsToApply.length,
      pageErrors,
      visual: {
        pose: visualPose,
        screenshot: replayViewPath,
        originalScreenshot,
        pick: replayPick,
        originalPick: origPick,
        pickDeltaCells,
      },
      physicsRepro,
      trafficRepro,
      reproduced: Boolean(
        physicsRepro?.reproduced ||
        trafficRepro?.reproduced ||
        (bundle.feedback && replayPick && (!origPick || (pickDeltaCells !== null && pickDeltaCells < 25))),
      ),
    }

    const reportPath = join(outDir, 'replay-report.json')
    writeFileSync(reportPath, JSON.stringify(report, null, 2))
    await context.close()
    return { report, reportPath, outDir }
  } finally {
    if (ownBrowser) await browser.close()
    if (server) server.stop()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]
  if (!file || file.startsWith('--')) {
    console.error('Usage: node engine/replay.mjs <bundle.json> [--out DIR] [--url URL] [--dist dist-sf] [--inspect] [--headed]')
    process.exit(2)
  }
  if (process.argv.includes('--inspect')) {
    const bundle = JSON.parse(readFileSync(resolve(file), 'utf8'))
    const unclean = readUncleanExit(bundle)
    console.log(`Bundle ${bundle.id || bundle.sessionId || file} (${bundle.kind || 'session'}, reason=${bundle.reason || '-'})`)
    if (bundle.feedback?.message) console.log(`  feedback: "${bundle.feedback.message}"`)
    if (unclean) for (const line of formatUncleanExit(unclean)) console.log(line)
    else console.log('  unclean_exit: none')
    process.exit(0)
  }
  const { report, reportPath } = await replayBundle(file, {
    out: arg('out', ''),
    url: arg('url', ''),
    dist: arg('dist', ''),
  })
  console.log(`Replay complete -> ${reportPath}`)
  if (report.feedback?.message) console.log(`  feedback: "${report.feedback.message}"`)
  if (report.uncleanExit) for (const line of formatUncleanExit(report.uncleanExit)) console.log(line)
  console.log(`  visual:   ${report.visual.screenshot}`)
  if (report.visual.pick) {
    const g = report.visual.pick.geo
    console.log(`  pick:     cell ${report.visual.pick.cell.join(',')} mat=${report.visual.pick.material} dist=${report.visual.pick.distanceM}m${g?.tile ? ` tile=${g.tile} (${g.latLon?.join(', ')})` : ''}${report.visual.pickDeltaCells !== null ? ` delta=${report.visual.pickDeltaCells} cells` : ''}`)
  }
  if (report.physicsRepro) console.log(`  physics:  reproduced=${report.physicsRepro.reproduced} (${report.physicsRepro.replayedFrames} frames, moved ${report.physicsRepro.displacementM} m, ${report.physicsRepro.allAnomalies.length} anomalies)`)
  if (report.trafficRepro) console.log(`  traffic:  reproduced=${report.trafficRepro.reproduced} (${report.trafficRepro.carsObserved} cars, ${report.trafficRepro.anomalies.length} anomalies)`)
  if (report.pageErrors.length) console.log(`  errors:   ${report.pageErrors.join('; ')}`)
}
