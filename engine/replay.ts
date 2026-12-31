#!/usr/bin/env node
// Best-effort issue & play-session replayer (#64, #393).
// Loads a saved feedback or session bundle from ~/.village/engine/inbox/ into real Chrome with WebGPU,
// restores world settings & recorded edits, captures the visual view + pick target (`viewRestored`), and replays
// physics/input (keyboard + touch stick + driving) and traffic windows to attempt reproducing recorded anomalies.
//
//   node replay.ts <bundle.json> [--out DIR] [--url http://127.0.0.1:port] [--dist dist-sf] [--headed]
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, chrome, here, serve, still } from './test/kit.mjs'
import { plain } from './player/serve.ts'
import { classifyFeedback } from './scan.ts'
import type { Browser, Page } from 'playwright'
import type { Anomaly, AnomalyKind, CrashBreadcrumb, CrashEvent, FeedbackPayload, GeoRef, Keyframe, ReplayEdit, SessionTrace } from './page/recorder.ts'

type Mode = Keyframe['mode']
type Settings = Partial<SessionTrace['meta']['settings']>

/**
 * A saved report as it is read back: what the page's recorder wrote and what the inbox added (`id`, `screenshotFile`).
 * It may come of an older page, so any part may be missing; what is there is taken to be as the recorder writes it.
 */
export interface ReplayBundle extends Partial<Omit<SessionTrace, 'meta' | 'summary'>> {
  id?: string
  screenshotFile?: string
  meta?: Partial<Omit<SessionTrace['meta'], 'settings'>> & { settings?: Settings }
  summary?: Partial<SessionTrace['summary']>
  feedback?: FeedbackPayload['feedback'] | null
}

/** The end of a session that never said it ended: its anomaly's words and the breadcrumb it left. */
export interface UncleanExit { summary: string | null; ageMs: number | null; where: GeoRef | null; breadcrumb: CrashBreadcrumb | null }

export interface ReplayOptions {
  /** How much faster than recorded (1; at least 0.25). */
  speed?: number
  /** Only the last so many keyframes. */
  maxFrames?: number
  /** Empties the page's recorder once the first keyframe's mode is set, so that only the replay's own anomalies are in it. */
  clearRecorderAfterInit?: boolean
  onKeyframe?(index: number, keyframe: Keyframe): void
}

/** What a replay of keyframes did, and what it could not. */
export interface KeyframeReplay {
  replayedFrames: number
  modeCounts: Record<Mode, number>
  editsReplayed: number
  blastsReplayed: number
  crashesReplayed: number
  failedSteps: number
  firstError: string | null
}

/** What a replay of a crash breadcrumb did. Where it stood and in which mode only when there was one to replay. */
export interface UncleanReplay {
  replayed: boolean
  eventsReplayed: number
  failedSteps: number
  firstError: string | null
  pos?: number[]
  mode?: Mode
  ui?: Partial<CrashBreadcrumb['ui']>
}

/** Whether what was reported happened again. */
export interface Repro { reproduced: boolean }
interface PhysicsRepro extends Repro, Pick<KeyframeReplay, 'replayedFrames' | 'modeCounts' | 'failedSteps' | 'firstError'> {
  displacementM: number
  targetKinds: AnomalyKind[]
  matchedAnomalies: Anomaly[]
  allAnomalies: Anomaly[]
  screenshot: string
}
interface TrafficRepro extends Repro {
  streetRng: number | null
  waitMs: number
  carsObserved: number
  anomalies: Anomaly[]
  screenshot: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const fmtMb = (bytes: unknown) => (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? `${(bytes / 1048576).toFixed(1)} MB` : '0 MB')

/** Target anomaly kinds handled by physics/input replay and traffic replay (#393). */
export const PHYSICS_REPRO_KINDS: readonly AnomalyKind[] = ['player_stuck', 'fell_under_ground', 'inside_solid', 'nan_state', 'physics_explosion', 'vehicle_flipped']
export const TRAFFIC_REPRO_KINDS: readonly AnomalyKind[] = ['vehicle_overlap', 'vehicle_stuck', 'vehicle_in_solid', 'vehicle_flipped', 'vehicle_ground_glitch']

/** Returns how long (ms) traffic replay must observe so stuck/queued anomalies can exceed detector thresholds (#393). */
export function trafficWaitMsForBundle(anomalies: Pick<Anomaly, 'kind' | 'detail'>[] | null | undefined) {
  const list = Array.isArray(anomalies) ? anomalies : []
  const stucks = list.filter((a) => a?.kind === 'vehicle_stuck')
  if (!stucks.length) return 3500
  const queued = stucks.some((a) => a?.detail?.waitReason === 'obstruction-no-bypass')
  return queued ? 46_500 : 13_500
}

/**
 * Splits recorded edits around `firstT` while keeping any in-window `reset` (`t >= firstT`)
 * at its timestamp so replays execute in-window resets instead of silently dropping them (#393).
 */
export function splitReplayEdits(allEdits: ReplayEdit[] | null | undefined, firstT: number, hasWindow = true): { preEdits: ReplayEdit[]; timedEdits: ReplayEdit[] } {
  const list = Array.isArray(allEdits) ? allEdits : []
  if (!hasWindow) {
    const lastReset = list.map((e) => e?.op).lastIndexOf('reset')
    return { preEdits: lastReset >= 0 ? list.slice(lastReset + 1) : list, timedEdits: [] }
  }
  let lastPreReset = -1
  for (let i = 0; i < list.length; i++) {
    const ed = list[i]
    if (ed?.op === 'reset' && typeof ed.t === 'number' && ed.t < firstT) lastPreReset = i
  }
  const active = lastPreReset >= 0 ? list.slice(lastPreReset + 1) : list
  const preEdits = active.filter((ed) => typeof ed?.t === 'number' && ed.t < firstT)
  const timedEdits = active
    .filter((ed) => typeof ed?.t !== 'number' || ed.t >= firstT)
    .sort((a, b) => (a?.t ?? 0) - (b?.t ?? 0))
  return { preEdits, timedEdits }
}

/**
 * Computes honest replay outcome: `viewRestored` tracks camera/pick match, while `reproduced`
 * is true ONLY when a targeted physics or traffic anomaly actually re-fired (#393).
 */
export function evaluateReplayVerdict({ physicsRepro = null, trafficRepro = null, viewRestored = false }: { physicsRepro?: Repro | null; trafficRepro?: Repro | null; viewRestored?: boolean } = {}) {
  return {
    viewRestored: Boolean(viewRestored),
    reproduced: Boolean(physicsRepro?.reproduced || trafficRepro?.reproduced),
  }
}

/** Extracts the `unclean_exit` anomaly & breadcrumb from a feedback or session bundle, or null. */
export function readUncleanExit(bundle: ReplayBundle | null | undefined): UncleanExit | null {
  const anomalies = Array.isArray(bundle?.anomalies) ? bundle.anomalies : []
  const anomaly = anomalies.find((a) => a?.kind === 'unclean_exit') ?? null
  // What the recorder puts into this kind's detail (page/recorder/recovery-probe.ts).
  const breadcrumb = (anomaly?.detail?.breadcrumb as CrashBreadcrumb | undefined) ?? bundle?.previousCrash ?? null
  if (!anomaly && !breadcrumb) return null
  return {
    summary: anomaly?.summary ?? null,
    ageMs: (anomaly?.detail?.ageMs as number | undefined) ?? null,
    where: anomaly?.where ?? null,
    breadcrumb,
  }
}

/** Formats an `unclean_exit` crash breadcrumb into readable lines for the lead's CLI tools. */
export function formatUncleanExit(unclean: UncleanExit | null | undefined) {
  if (!unclean?.breadcrumb) return []
  const b = unclean.breadcrumb
  const lines: string[] = []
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
export function keysForKeyframe(kf: Keyframe | null | undefined): Set<string> {
  const keys = new Set<string>(Array.isArray(kf?.input?.held) ? kf.input.held : [])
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
 * Shared by `replay.ts` and `test/replay-session.mjs` (#255).
 */
export async function replayKeyframes(page: Page, bundle: ReplayBundle | null | undefined, options: ReplayOptions = {}): Promise<KeyframeReplay> {
  const keyframes = Array.isArray(bundle?.keyframes) ? bundle.keyframes : []
  const allEdits = Array.isArray(bundle?.edits) ? bundle.edits : []
  const allEvents = Array.isArray(bundle?.events) ? bundle.events : []
  const settings: Settings = bundle?.meta?.settings || {}
  const maxFrames = Number(options.maxFrames ?? keyframes.length)
  const speed = Math.max(0.25, Number(options.speed ?? 1))
  const windowKfs = maxFrames < keyframes.length ? keyframes.slice(-maxFrames) : keyframes

  let failedSteps = 0
  let firstError: string | null = null
  const runStep = async (label: string, fn: () => unknown) => {
    try {
      await fn()
      return true
    } catch (err) {
      failedSteps++
      if (!firstError) firstError = `${label}: ${err instanceof Error ? err.message : String(err)}`
      return false
    }
  }

  // Apply recorded environment settings (hour, rain, fog, graphics, scale)
  await runStep('settings', () => page.evaluate((s) => {
    const e = globalThis.engine
    if (!e) throw new Error('engine not ready')
    if (typeof s.hour === 'number') e.hour = s.hour
    if (typeof s.rain === 'number') e.rain = s.rain
    if (typeof s.fog === 'number') e.fog = s.fog
    if (typeof s.graphics === 'string' && e.graphics) e.graphics.preset = s.graphics
  }, settings))

  // Split edits into pre-window and in-window, preserving in-window `reset` edits at their timestamp (#393)
  const firstT = windowKfs[0]?.t ?? 0
  const { preEdits, timedEdits } = splitReplayEdits(allEdits, firstT, windowKfs.length > 0)

  let editsReplayed = 0
  let blastsReplayed = 0
  if (preEdits.length) {
    const ok = await runStep('preEdits', () => page.evaluate((edits) => {
      const e = globalThis.engine
      if (!e) throw new Error('engine not ready')
      const was = e.recorder?.enabled
      if (e.recorder) e.recorder.enabled = false
      try {
        for (const ed of edits) e.replayEdit?.(ed)
      } finally {
        if (e.recorder && was) e.recorder.enabled = true
      }
    }, preEdits))
    if (ok) {
      editsReplayed += preEdits.length
      blastsReplayed += preEdits.filter((ed) => ed.op === 'strike' || ed.op === 'cut').length
    }
    await sleep(500)
  }

  // Recorded crash events in the keyframe window so high-speed bumps can be reproduced where traffic differed.
  const timedCrashes = allEvents
    .filter((ev) => ev?.kind === 'crash' && typeof ev.t === 'number' && ev.t >= firstT)
    .sort((a, b) => a.t - b.t)

  const modeCounts: Record<Mode, number> = { flying: 0, foot: 0, riding: 0 }
  let crashesReplayed = 0
  let editCursor = 0
  let crashCursor = 0
  let curMode: Mode | null = null
  let clearedAfterFirstMode = !options.clearRecorderAfterInit
  const heldNow = new Set<string>()

  const ensureMode = async (kf: Keyframe) => {
    const mode = kf.mode || 'flying'
    if (mode === curMode) {
      // If riding and car drifted very far (> 35 m) from recorded ride position, re-sync with recorder disabled around teleport (#393).
      if (mode === 'riding' && kf.ride?.at) {
        await runStep('resyncRide', () => page.evaluate(({ at, rot }) => {
          const e = globalThis.engine, car = e?.alive?.riding
          if (!car?.alive) return
          const w = e.alive.where(car)
          if (!w) return
          if (Math.hypot(w.at[0] - at[0], w.at[2] - at[2]) > 350) {
            const gy = Math.round(e.ground(at[0] / 10, at[2] / 10) * 10)
            const y = gy > -25 ? Math.max(at[1], gy + 6) : at[1]
            const was = e.recorder?.enabled
            if (e.recorder) {
              e.recorder.noteTeleport?.({ thingId: car.id, target: [at[0], y, at[2]], reason: 'replay' })
              e.recorder.enabled = false
            }
            try {
              e.alive.place(car, [at[0], y, at[2]], rot ?? [0, 0, 0, 1])
            } finally {
              if (e.recorder && was) e.recorder.enabled = true
            }
          }
        }, { at: kf.ride!.at, rot: kf.ride!.rot }))
      }
      return
    }
    curMode = mode
    await runStep(`mode:${mode}`, () => page.evaluate(async (kf) => {
      const e = globalThis.engine
      if (!e) throw new Error('engine not ready')
      const was = e.recorder?.enabled
      if (e.recorder) e.recorder.enabled = false
      try {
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
        e.recorder?.noteTeleport?.({ reason: 'replay' })
      } finally {
        if (e.recorder && was) e.recorder.enabled = true
      }
    }, kf))
    if (!clearedAfterFirstMode) {
      clearedAfterFirstMode = true
      await runStep('clearRecorder', () => page.evaluate(() => { globalThis.engine?.recorder?.clear?.() }))
    }
    await sleep(300)
  }

  for (let i = 0; i < windowKfs.length; i++) {
    const kf = windowKfs[i]
    const next = windowKfs[i + 1]
    const mode = kf.mode || 'flying'
    modeCounts[mode] = (modeCounts[mode] ?? 0) + 1
    options.onKeyframe?.(i, kf)

    await ensureMode(kf)

    // Apply any recorded edits/blasts/resets whose timestamp arrived by this keyframe
    const dueEdits: ReplayEdit[] = []
    while (editCursor < timedEdits.length && (timedEdits[editCursor].t ?? firstT) <= kf.t) {
      dueEdits.push(timedEdits[editCursor++])
    }
    if (dueEdits.length) {
      const ok = await runStep(`edits@${kf.t}`, () => page.evaluate((edits) => {
        const e = globalThis.engine
        if (!e) throw new Error('engine not ready')
        for (const ed of edits) e.replayEdit?.(ed)
      }, dueEdits))
      if (ok) {
        editsReplayed += dueEdits.length
        blastsReplayed += dueEdits.filter((ed) => ed.op === 'strike' || ed.op === 'cut').length
      }
    }

    // Reproduce recorded crash events when driving (spawns a car directly ahead if none was struck)
    while (crashCursor < timedCrashes.length && timedCrashes[crashCursor].t <= kf.t) {
      crashCursor++
      if (mode === 'riding' && crashesReplayed < 4) {
        const ok = await runStep(`crash@${kf.t}`, () => page.evaluate(async () => {
          const e = globalThis.engine, car = e?.alive?.riding
          if (!car?.alive) return
          const w = e.alive.where(car)
          if (!w) return
          const bx = Math.round(w.at[0] + w.front[0] * 140), bz = Math.round(w.at[2] + w.front[2] * 140)
          const by = Math.round(e.ground(bx / 10, bz / 10) * 10) + 5
          if (by > -25) await e.alive.spawn(e.fineCar([bx, by, bz]))
        }))
        if (ok) crashesReplayed++
      }
    }

    const wantKeys = keysForKeyframe(kf)
    const toRelease = [...heldNow].filter((k) => !wantKeys.has(k))
    const toPress = [...wantKeys].filter((k) => !heldNow.has(k))
    for (const k of toRelease) heldNow.delete(k)
    for (const k of toPress) heldNow.add(k)

    await runStep(`keyframe[${i}]`, () => page.evaluate(({ toRelease, toPress, pose, mode }) => {
      const e = globalThis.engine
      if (!e) throw new Error('engine not ready')
      for (const k of toRelease) e.input.hold(k, false)
      for (const k of toPress) e.input.hold(k, true)
      if (mode === 'flying' && Array.isArray(pose) && pose.length >= 5) {
        Object.assign(e.pose, { x: pose[0], y: pose[1], z: pose[2], yaw: pose[3], pitch: pose[4] })
      } else if (Array.isArray(pose) && pose.length >= 5) {
        e.pose.yaw = pose[3]
        e.pose.pitch = pose[4]
      }
    }, { toRelease, toPress, pose: kf.pose, mode }))

    const rawMs = next ? Math.max(40, Math.min(350, next.t - kf.t)) : 200
    await sleep(Math.max(30, Math.round(rawMs / speed)))
  }

  // Apply any trailing edits after the final keyframe
  if (editCursor < timedEdits.length) {
    const rest = timedEdits.slice(editCursor)
    const ok = await runStep('trailingEdits', () => page.evaluate((edits) => {
      const e = globalThis.engine
      if (!e) throw new Error('engine not ready')
      for (const ed of edits) e.replayEdit?.(ed)
    }, rest))
    if (ok) {
      editsReplayed += rest.length
      blastsReplayed += rest.filter((ed) => ed.op === 'strike' || ed.op === 'cut').length
    }
  }

  // Release all held inputs
  if (heldNow.size) {
    await runStep('releaseKeys', () => page.evaluate((keys) => { for (const k of keys) globalThis.engine?.input?.hold?.(k, false) }, [...heldNow]))
    heldNow.clear()
  }

  return {
    replayedFrames: windowKfs.length,
    modeCounts,
    editsReplayed,
    blastsReplayed,
    crashesReplayed,
    failedSteps,
    firstError,
  }
}

/**
 * Re-drives an `unclean_exit` crash breadcrumb (`previousCrash`: position, mode, graphics/scale,
 * recent event ring, UI state, and counts) on a live page (#255).
 */
export async function replayUncleanExit(page: Page, unclean: UncleanExit | null | undefined, options: { onEvent?(event: CrashEvent): void } = {}): Promise<UncleanReplay> {
  const b = unclean?.breadcrumb
  if (!b) return { replayed: false, eventsReplayed: 0, failedSteps: 0, firstError: null }

  let failedSteps = 0
  let firstError: string | null = null
  const runStep = async (label: string, fn: () => unknown) => {
    try {
      await fn()
      return true
    } catch (err) {
      failedSteps++
      if (!firstError) firstError = `${label}: ${err instanceof Error ? err.message : String(err)}`
      return false
    }
  }

  const pos = Array.isArray(b.pos) && b.pos.length === 3 ? b.pos : [52136, 30, 66351]
  const mode = b.mode || 'foot'

  // 1. Apply crash breadcrumb's graphics/scale and move to its position & mode.
  await runStep('init', () => page.evaluate(async ({ pos, mode, perf }) => {
    const e = globalThis.engine
    if (!e) throw new Error('engine not ready')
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
  }, { pos, mode, perf: b.perf ?? null }))
  await sleep(1200)

  // 2. Replay the crash breadcrumb's recorded event sequence.
  const evs = Array.isArray(b.events) ? b.events : []
  let replayedEvents = 0
  let sawBlast = false

  for (const ev of evs) {
    if (!ev?.kind) continue
    options.onEvent?.(ev)
    let ok = true
    if (ev.kind === 'mount') {
      ok = await runStep('event:mount', () => page.evaluate(async () => {
        const e = globalThis.engine
        if (!e) throw new Error('engine not ready')
        if (e.alive.riding) return
        const cx = Math.round(e.pose.x * 10), cz = Math.round(e.pose.z * 10)
        const cy = Math.round(e.ground(e.pose.x, e.pose.z) * 10) + 5
        const car = await e.alive.spawn(e.fineCar([cx, cy > -20 ? cy : Math.round(e.pose.y * 10), cz]))
        if (car?.alive) e.alive.mount(car)
      }))
      await sleep(500)
    } else if (ev.kind === 'dismount') {
      ok = await runStep('event:dismount', () => page.evaluate(() => { if (globalThis.engine?.alive?.riding) globalThis.engine.alive.mount(null) }))
      await sleep(300)
    } else if (ev.kind === 'blast') {
      sawBlast = true
      ok = await runStep('event:blast', () => page.evaluate(async () => {
        const e = globalThis.engine
        if (!e) throw new Error('engine not ready')
        if (e.alive.riding) e.alive.mount(null)
        for (let k = 0; k < 12; k++) {
          e.pose.yaw = (k * Math.PI * 2) / 12
          e.pose.pitch = 0.1
          const hit = await e.pick(0, 0).catch(() => null)
          if (hit && hit.t > 50 && hit.t < 420) break
        }
        e.pickTool(9)
        e.input.use()
      }))
      await sleep(900)
    } else if (ev.kind === 'crash') {
      ok = await runStep('event:crash', () => page.evaluate(async () => {
        const e = globalThis.engine
        if (!e) throw new Error('engine not ready')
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
            if (by > -25) await e.alive.spawn(e.fineCar([bx, by, bz]))
          }
          e.input.hold('KeyW', true)
          e.input.hold('ShiftLeft', true)
        }
      }))
      await sleep(2200)
      await runStep('event:crash-release', () => page.evaluate(() => {
        globalThis.engine?.input?.hold?.('KeyW', false)
        globalThis.engine?.input?.hold?.('ShiftLeft', false)
      }))
    } else if (ev.kind === 'settings_opened') {
      ok = await runStep('event:settings_opened', () => page.evaluate(() => globalThis.engine?.realmControls?.fold?.(false)))
      await sleep(700)
    } else if (ev.kind === 'settings_closed') {
      ok = await runStep('event:settings_closed', () => page.evaluate(() => globalThis.engine?.realmControls?.fold?.(true)))
      await sleep(400)
    } else if (ev.kind === 'map_opened') {
      ok = await runStep('event:map_opened', () => page.evaluate(() => globalThis.engine?.map?.toggle?.(true)))
      await sleep(1000)
      await runStep('event:map_closed', () => page.evaluate(() => globalThis.engine?.map?.toggle?.(false)))
      await sleep(400)
    } else if (ev.kind === 'graphics_changed') {
      const nextPreset = typeof ev.data?.preset === 'string' ? ev.data.preset : 'medium'
      ok = await runStep('event:graphics_changed', () => page.evaluate((p) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.preset = p }, nextPreset))
      await sleep(600)
      await runStep('event:graphics_restore', () => page.evaluate((p) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.preset = p }, b.perf?.graphics || 'high'))
      await sleep(600)
    } else if (ev.kind === 'scale_changed') {
      const sc = typeof ev.data?.scale === 'number' ? ev.data.scale : 0.6
      ok = await runStep('event:scale_changed', () => page.evaluate((s) => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { scale: s } }, sc))
      await sleep(450)
    }
    if (ok) replayedEvents++
  }

  // 3. Honor breadcrumb counts.blasts if blasts occurred before the 20-event ring window.
  if (!sawBlast && (b.counts?.blasts ?? 0) > 0) {
    const n = Math.min(3, b.counts.blasts)
    for (let i = 0; i < n; i++) {
      await runStep(`blast-fallback[${i}]`, () => page.evaluate(() => { const e = globalThis.engine; if (!e) throw new Error('engine not ready'); e.pickTool(9); e.input.use() }))
      await sleep(700)
    }
  }

  // 4. Restore final UI state recorded in the crash breadcrumb (settings / map open at crash time).
  if (b.ui?.settings) {
    await runStep('ui:settings-open', () => page.evaluate(() => globalThis.engine?.realmControls?.fold?.(false)))
    await sleep(900)
    await runStep('ui:settings-close', () => page.evaluate(() => globalThis.engine?.realmControls?.fold?.(true)))
  }
  if (b.ui?.map) {
    await runStep('ui:map-open', () => page.evaluate(() => globalThis.engine?.map?.toggle?.(true)))
    await sleep(900)
    await runStep('ui:map-close', () => page.evaluate(() => globalThis.engine?.map?.toggle?.(false)))
  }
  await runStep('restore-auto-scale', () => page.evaluate(() => { if (globalThis.engine?.graphics) globalThis.engine.graphics.resolution = { auto: true } }))

  return { replayed: true, eventsReplayed: replayedEvents, failedSteps, firstError, pos, mode, ui: b.ui ?? {} }
}

/**
 * Decides whether `replayBundle` should serve a prebuilt `dist-sf` directory instead of the live worktree engine (#2975).
 * Explicit `--dist` always wins; an explicit `--url` without `--dist` never switches to `dist-sf`; otherwise an auto-discovered
 * `dist-sf` is used only when its `sf/current.json` mtime is at least as new as the latest source change and the tree is clean,
 * so linked worktrees with stale shared `dist-sf` symlinks replay against current branch code instead of old assets.
 */
export function shouldUseDistSf(opts: {
  explicitDist?: string
  explicitUrl?: string
  localRealm?: string | null
  distIndexExists: boolean
  distBuiltMs?: number | null
  sourceModifiedMs?: number | null
  sourceDirty?: boolean
}): boolean {
  if (opts.explicitDist) return true
  if (opts.explicitUrl) return false
  if (opts.localRealm !== 'sf' || !opts.distIndexExists) return false
  if (opts.sourceDirty) return false
  if (typeof opts.distBuiltMs !== 'number' || !Number.isFinite(opts.distBuiltMs)) return false
  if (typeof opts.sourceModifiedMs === 'number' && Number.isFinite(opts.sourceModifiedMs) && opts.sourceModifiedMs > opts.distBuiltMs) {
    return false
  }
  return true
}

function readDistSfFreshness(distDir: string): { distBuiltMs: number | null; sourceModifiedMs: number | null; sourceDirty: boolean } {
  let distBuiltMs: number | null = null
  try {
    distBuiltMs = statSync(join(distDir, 'sf', 'current.json')).mtimeMs
  } catch { /* incomplete or missing current.json */ }
  const repoRoot = resolve(here, '..')
  const paths = ['engine/sf', 'engine/page', 'engine/core', 'engine/kit', 'games/voxels-world/places/sf']
  let sourceModifiedMs: number | null = null
  let sourceDirty = false
  try {
    const ct = Number(execFileSync('git', ['log', '-1', '--format=%ct', '--', ...paths], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
    if (Number.isFinite(ct) && ct > 0) sourceModifiedMs = ct * 1000
    const status = execFileSync('git', ['status', '--porcelain', '--', ...paths], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    sourceDirty = status.length > 0
  } catch { /* outside a git checkout */ }
  return { distBuiltMs, sourceModifiedMs, sourceDirty }
}

/**
 * Replays a saved feedback or session bundle against the live engine in headless Chrome.
 * Can be called programmatically (e.g. from games/voxels-world/test/telemetry.mjs) or via CLI.
 */
export async function replayBundle(bundlePath: string, options: { out?: string; url?: string; dist?: string; browser?: Browser } = {}) {
  const absBundle = resolve(bundlePath)
  const bundle = JSON.parse(readFileSync(absBundle, 'utf8')) as ReplayBundle
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-replay-${bundle.id || Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  // Copy original screenshot beside replay output when present
  const origShotSrc = bundle.screenshotFile ? join(dirname(absBundle), bundle.screenshotFile) : null
  let originalScreenshot: string | null = null
  if (origShotSrc && existsSync(origShotSrc)) {
    const ext = extname(origShotSrc) || '.jpg'
    originalScreenshot = join(outDir, `original${ext}`)
    copyFileSync(origShotSrc, originalScreenshot)
  }

  const meta: NonNullable<ReplayBundle['meta']> = bundle.meta || {}
  const distDir = options.dist ? resolve(options.dist) : join(here, 'dist-sf')
  const distIndexExists = existsSync(join(distDir, 'sf', 'index.html'))
  const freshness = !options.dist && !options.url && meta.localRealm === 'sf' && distIndexExists
    ? readDistSfFreshness(distDir)
    : { distBuiltMs: null, sourceModifiedMs: null, sourceDirty: false }
  const useSf = shouldUseDistSf({
    explicitDist: options.dist,
    explicitUrl: options.url,
    localRealm: meta.localRealm,
    distIndexExists,
    ...freshness,
  })

  let server: { url: string; stop(): unknown } | null = null
  let baseUrl = options.url || ''
  if (!baseUrl) {
    if (useSf && distIndexExists) {
      server = await plain(distDir, '127.0.0.1', 0)
      baseUrl = server.url
    } else {
      server = await serve('/dev/null')
      baseUrl = server.url
    }
  }

  const browser: Browser = options.browser || await chrome()
  const ownBrowser = !options.browser
  const viewport = Array.isArray(meta.viewport) && meta.viewport.length === 2 ? { width: Math.max(320, Math.min(1920, meta.viewport[0])), height: Math.max(240, Math.min(1200, meta.viewport[1])) } : { width: 1280, height: 720 }

  const pageErrors: string[] = []
  try {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    const page = await context.newPage()
    page.on('pageerror', (e) => pageErrors.push(e.message))

    const settings: Settings = meta.settings || {}
    const params = new URLSearchParams()
    if (!useSf) {
      params.set('fly', '0')
      if (meta.bay || meta.localRealm === 'sf') params.set('bay', '1')
    }
    if (settings.hour !== null && settings.hour !== undefined) params.set('hour', String(settings.hour))
    if (settings.rain) params.set('rain', String(settings.rain))
    if (settings.fog) params.set('fog', String(settings.fog))
    params.set('scale', String(settings.scale || 0.75))

    const targetUrl = useSf
      ? `${baseUrl}/sf/index.html?${params.toString()}`
      : `${baseUrl}/city?${params.toString()}`

    await page.goto(targetUrl)
    // (`ready` may not be there yet: undefined is not over 0.)
    await page.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready! > 0, null, { timeout: 90_000 })

    // If SF landing first-view is up, engage directly so pose/streetLife are live.
    if (useSf) {
      await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine?.explore, null, { timeout: 120_000 }).catch(() => {})
    }
    const hadExplore = await page.evaluate(() => {
      const e = globalThis.engine
      if (e.explore && e.explore.state !== 'in') {
        void e.explore.go()
        return true
      }
      return false
    })
    if (hadExplore) {
      await page.waitForFunction(() => !globalThis.engine.explore || globalThis.engine.explore.state === 'in', null, { timeout: 60_000 }).catch(() => {})
    }

    // Record served release & warn on build mismatch (#393)
    const servedRelease = await page.evaluate(async () => {
      try {
        const snap = await globalThis.engine?.recorder?.snapshot?.({ reason: 'release-check', pick: false, voxelBox: false })
        return snap?.meta?.release ?? null
      } catch {
        return null
      }
    })
    const recordedRelease = meta.release ?? null
    const releaseMismatch = Boolean(recordedRelease && servedRelease && recordedRelease !== servedRelease)

    // 1. Replay recorded world edits (up to last reset, then edits after)
    const allEdits = Array.isArray(bundle.edits) ? bundle.edits : []
    const lastResetIdx = allEdits.map((e) => e.op).lastIndexOf('reset')
    const editsToApply = lastResetIdx >= 0 ? allEdits.slice(lastResetIdx + 1) : allEdits
    if (editsToApply.length) {
      await page.evaluate((edits) => {
        const e = globalThis.engine
        const was = e.recorder?.enabled
        if (e.recorder) e.recorder.enabled = false
        try {
          for (const ed of edits) e.replayEdit?.(ed)
        } finally {
          if (e.recorder && was) e.recorder.enabled = true
        }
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
        const was = e.recorder?.enabled
        if (e.recorder) e.recorder.enabled = false
        try {
          if (e.alive?.riding) e.alive.mount(null)
          if (e.me?.on) e.me.walk(false)
          Object.assign(e.pose, { x: pose[0], y: pose[1], z: pose[2], yaw: pose[3], pitch: pose[4] })
          if (Number.isFinite(pose[5])) e.fov = pose[5]
          if (settings.hour !== null && settings.hour !== undefined) e.hour = settings.hour
          if (typeof settings.rain === 'number') e.rain = settings.rain
          if (typeof settings.fog === 'number') e.fog = settings.fog
          e.recorder?.noteTeleport?.({ reason: 'replay' })
        } finally {
          if (e.recorder && was) e.recorder.enabled = true
        }
      }, { pose: visualPose, settings })
      // Let world.update() enqueue the sectors around the teleported eye before waiting for still().
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await still(page, { limit: 45_000 }).catch(() => {})
      await sleep(250)
    }

    const replayViewPath = join(outDir, 'replay-view.png')
    await page.screenshot({ path: replayViewPath })
    const replayPick = await page.evaluate((pin) => globalThis.engine.recorder!.pickAt(pin ?? null), bundle.feedback?.pin ?? null)

    const origPick = bundle.pick || null
    const pickDeltaCells = origPick && replayPick
      ? Math.round(Math.hypot(origPick.cell[0] - replayPick.cell[0], origPick.cell[1] - replayPick.cell[1], origPick.cell[2] - replayPick.cell[2]) * 10) / 10
      : null

    // 3. Decide whether physics/input replay or traffic replay is needed (#393: include touch stick, driving, flipped, ground glitch)
    const anomalies = Array.isArray(bundle.anomalies) ? bundle.anomalies : []
    const fbCat = bundle.feedback ? classifyFeedback(bundle.feedback.message, bundle.feedback.category) : ''
    const wantPhysics =
      fbCat === 'stuck' ||
      anomalies.some((a) => PHYSICS_REPRO_KINDS.includes(a.kind)) ||
      keyframes.some((k) => k.mode !== 'flying' && ((k.input?.held?.length ?? 0) > 0 || Math.hypot(k.input?.stick?.[0] ?? 0, k.input?.stick?.[1] ?? 0) > 0.25))

    const wantTraffic =
      fbCat === 'vehicle' ||
      anomalies.some((a) => TRAFFIC_REPRO_KINDS.includes(a.kind))

    let physicsRepro: PhysicsRepro | null = null
    if (wantPhysics && keyframes.length >= 2) {
      // Drive the last 8 s window through replayKeyframes so touch stick AND riding mode both replay (#393)
      const endT = keyframes.at(-1)!.t
      const windowKfs = keyframes.filter((k) => k.t >= endT - 8000)
      const firstKf = windowKfs[0]
      if (firstKf) {
        const kfRun = await replayKeyframes(
          page,
          { ...bundle, keyframes: windowKfs, edits: [], events: Array.isArray(bundle.events) ? bundle.events : [] },
          { speed: 1, clearRecorderAfterInit: true },
        )

        const physShot = join(outDir, 'replay-physics-end.png')
        await page.screenshot({ path: physShot })
        const physState = await page.evaluate(() => {
          const e = globalThis.engine
          const ride = e.alive?.riding ? e.alive.where(e.alive.riding) : null
          return {
            pose: { ...e.pose },
            foot: e.me?.feet ?? null,
            ride: ride ? { at: [...ride.at] } : null,
            anomalies: [...e.recorder!.anomalies],
            summary: e.recorder!.summary(),
          }
        })
        const startPos = firstKf.ride?.at || firstKf.foot?.at || [firstKf.pose[0] * 10, firstKf.pose[1] * 10, firstKf.pose[2] * 10]
        const endPos = physState.ride?.at || physState.foot?.at || [physState.pose.x * 10, physState.pose.y * 10, physState.pose.z * 10]
        const targetKinds = new Set(anomalies.filter((a) => PHYSICS_REPRO_KINDS.includes(a.kind)).map((a) => a.kind))
        if (fbCat === 'stuck') targetKinds.add('player_stuck')
        // Require at least one explicit target kind so unrelated anomalies never mark a bundle reproduced (#393)
        const matched = targetKinds.size > 0 ? physState.anomalies.filter((a) => targetKinds.has(a.kind)) : []
        physicsRepro = {
          replayedFrames: kfRun.replayedFrames,
          modeCounts: kfRun.modeCounts,
          failedSteps: kfRun.failedSteps,
          firstError: kfRun.firstError,
          displacementM: Math.round(Math.hypot(endPos[0] - startPos[0], endPos[2] - startPos[2])) / 10,
          targetKinds: [...targetKinds],
          reproduced: matched.length > 0,
          matchedAnomalies: matched,
          allAnomalies: physState.anomalies,
          screenshot: physShot,
        }
      }
    }

    let trafficRepro: TrafficRepro | null = null
    if (wantTraffic && keyframes.length >= 1) {
      const endT = keyframes.at(-1)!.t
      const firstKf = keyframes.find((k) => k.t >= endT - 6000) || keyframes[0]
      const hasStreet = await page.evaluate((kf) => {
        const e = globalThis.engine
        if (!e.street) return false
        e.recorder!.clear() // (This page was opened once its recorder was there.)
        Object.assign(e.pose, { x: kf.pose[0], y: kf.pose[1], z: kf.pose[2], yaw: kf.pose[3], pitch: kf.pose[4] })
        e.street.reset()
        if (typeof kf.streetRng === 'number' && kf.streetRng !== 0) e.street.rng = kf.streetRng
        return true
      }, firstKf)
      if (hasStreet) {
        const trafficTargets = new Set(anomalies.filter((a) => TRAFFIC_REPRO_KINDS.includes(a.kind)).map((a) => a.kind))
        const matchKinds = trafficTargets.size > 0 ? trafficTargets : new Set(TRAFFIC_REPRO_KINDS)
        const waitMs = trafficWaitMsForBundle(anomalies)
        const deadline = Date.now() + waitMs
        let trState: { anomalies: Anomaly[]; cars: number } = { anomalies: [], cars: 0 }
        while (true) {
          const remaining = deadline - Date.now()
          await sleep(Math.min(1000, Math.max(200, remaining)))
          trState = await page.evaluate(() => ({
            anomalies: [...globalThis.engine.recorder!.anomalies],
            cars: globalThis.engine.street!.snapshot(globalThis.engine.pose.x * 10, globalThis.engine.pose.z * 10, 900).length,
          }))
          if (trState.anomalies.some((a) => matchKinds.has(a.kind)) || Date.now() >= deadline) break
        }
        const trShot = join(outDir, 'replay-traffic-end.png')
        await page.screenshot({ path: trShot })
        const vehAnom = trState.anomalies.filter((a) => matchKinds.has(a.kind))
        trafficRepro = {
          streetRng: firstKf.streetRng,
          waitMs,
          carsObserved: trState.cars,
          reproduced: vehAnom.length > 0,
          anomalies: vehAnom,
          screenshot: trShot,
        }
      }
    }

    const viewRestored = Boolean(replayPick && (!origPick || (pickDeltaCells !== null && pickDeltaCells < 25)))
    const verdict = evaluateReplayVerdict({ physicsRepro, trafficRepro, viewRestored })

    const report = {
      bundlePath: absBundle,
      bundleId: bundle.id || bundle.sessionId || null,
      feedback: bundle.feedback || null,
      uncleanExit,
      replayedAt: new Date().toISOString(),
      targetUrl,
      recordedRelease,
      servedRelease,
      releaseMismatch,
      editsReplayed: editsToApply.length,
      unreplayableEdits: bundle.summary?.unreplayableEdits ?? null,
      pageErrors,
      visual: {
        pose: visualPose,
        screenshot: replayViewPath,
        originalScreenshot,
        pick: replayPick,
        originalPick: origPick,
        pickDeltaCells,
        viewRestored: verdict.viewRestored,
      },
      physicsRepro,
      trafficRepro,
      viewRestored: verdict.viewRestored,
      reproduced: verdict.reproduced,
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
    console.error('Usage: node engine/replay.ts <bundle.json> [--out DIR] [--url URL] [--dist dist-sf] [--inspect] [--headed]')
    process.exit(2)
  }
  if (process.argv.includes('--inspect')) {
    const bundle = JSON.parse(readFileSync(resolve(file), 'utf8')) as ReplayBundle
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
  if (report.releaseMismatch) console.warn(`  WARNING:  release mismatch (recorded=${report.recordedRelease}, served=${report.servedRelease})`)
  if (report.unreplayableEdits) console.log(`  unreplayable edits: ${JSON.stringify(report.unreplayableEdits)}`)
  if (report.feedback?.message) console.log(`  feedback: "${report.feedback.message}"`)
  if (report.uncleanExit) for (const line of formatUncleanExit(report.uncleanExit)) console.log(line)
  console.log(`  visual:   ${report.visual.screenshot} (viewRestored=${report.viewRestored}, reproduced=${report.reproduced})`)
  if (report.visual.pick) {
    const g = report.visual.pick.geo
    console.log(`  pick:     cell ${report.visual.pick.cell.join(',')} mat=${report.visual.pick.material} dist=${report.visual.pick.distanceM}m${g?.tile ? ` tile=${g.tile} (${g.latLon?.join(', ')})` : ''}${report.visual.pickDeltaCells !== null ? ` delta=${report.visual.pickDeltaCells} cells` : ''}`)
  }
  if (report.physicsRepro) console.log(`  physics:  reproduced=${report.physicsRepro.reproduced} (${report.physicsRepro.replayedFrames} frames, moved ${report.physicsRepro.displacementM} m, ${report.physicsRepro.allAnomalies.length} anomalies)`)
  if (report.trafficRepro) console.log(`  traffic:  reproduced=${report.trafficRepro.reproduced} (${report.trafficRepro.carsObserved} cars, ${report.trafficRepro.anomalies.length} anomalies)`)
  if (report.pageErrors.length) console.log(`  errors:   ${report.pageErrors.join('; ')}`)
}
