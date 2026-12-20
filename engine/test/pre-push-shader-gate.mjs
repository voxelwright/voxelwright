#!/usr/bin/env node
// Fast Pre-Push Shader & Late-Compile Gate (#1610, NOT run in GitHub CI).
//
// Triggered ONLY when shader/render files change (~10-15 s total on a local GPU host):
//   (a) ~3-5 s warm-tab 3-camera per-pass GPU timestamp diff against rolling `engine/perf-baseline.json`
//       (per host: `knz-omarchy`, `steamdeck`), and
//   (b) ~10 s scripted First-5-Min smoke burst (boost, tracers, explosions, glass, rain)
//       asserting `latePipelineCompiles === 0`.
//
// Usage:
//   node engine/test/pre-push-shader-gate.mjs [--force] [--base origin/main] [--host knz-omarchy|steamdeck] [--update-baseline] [--skip-smoke] [--skip-diff]
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, chrome, has, here, serve } from './kit.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const BASELINE_PATH = join(here, 'perf-baseline.json')

const SHADER_RENDER_PATH_RE = new RegExp(
  '^(' +
    [
      'engine/page/pipeline-registry\\.ts$',
      'engine/page/march[^/]*\\.ts$',
      'engine/page/glow\\.ts$',
      'engine/page/far\\.ts$',
      'engine/page/taa[^/]*\\.ts$',
      'engine/page/gi[^/]*\\.ts$',
      'engine/page/restir\\.ts$',
      'engine/page/gtao\\.ts$',
      'engine/page/froxel-fog\\.ts$',
      'engine/page/volumetric-clouds\\.ts$',
      'engine/page/sky-lut\\.ts$',
      'engine/page/sun[^/]*\\.ts$',
      'engine/page/water\\.ts$',
      'engine/page/fog\\.ts$',
      'engine/page/hero-mesh/',
      'engine/page/husk-[^/]*\\.ts$',
      'engine/page/sculpted-car[^/]*\\.ts$',
      'engine/page/vehicle-pbr-[^/]*\\.ts$',
      'engine/page/vehicle-damage-[^/]*\\.ts$',
      'engine/page/driving-(?:vfx|optics)\\.ts$',
      'engine/page/combat-optics\\.ts$',
      'kits/combat/combat-tools\\.ts$',
      'engine/page/atmosphere-optics\\.ts$',
      'engine/page/billows\\.ts$',
      'engine/page/puffs\\.ts$',
      'engine/page/crumbs\\.ts$',
      'engine/page/pieces[^/]*\\.ts$',
      'engine/page/wheels\\.ts$',
      'engine/page/tracks\\.ts$',
      'engine/page/under\\.ts$',
      'engine/page/decals\\.ts$',
      'kits/characters/characters[^/]*\\.ts$',
      'engine/page/people\\.ts$',
      'engine/page/street-(?:furniture-view|sparks)\\.ts$',
      'engine/page/catenary-wires\\.ts$',
      'engine/page/grass\\.ts$',
      'engine/page/ambient-air\\.ts$',
      'engine/page/wind-field[^/]*\\.ts$',
      'engine/page/cloth-banners\\.ts$',
      'engine/page/ground-trails\\.ts$',
      'engine/page/brick-surface[^/]*\\.ts$',
      'engine/page/lights-cluster\\.ts$',
      'engine/page/dynamic-shadows\\.ts$',
      'engine/page/env-probe\\.ts$',
      'engine/page/gpu-frame-cost\\.ts$',
      'games/voxels-world/places/sf/main/(?:pipelines|pipeline-warmup|pipeline-prewarm|frame-loop|frame-gpu-times|frame-scratch|frame-budget|frame-scene|frame-scene-contract|frame-overlays|frame-post-fx|frame-froxel|frame-hero-view)\\.ts$',
      'engine/shader/',
      'engine/blocks/pass\\.ts$',
      '.*wgsl.*\\.ts$',
    ].join('|') +
    ')',
)

const CAMERAS = [
  { id: 'street', pose: { x: 80, y: 12, z: 407, yaw: 0.35, pitch: -0.14 }, hour: 13, rain: 0 },
  { id: 'skyline', pose: { x: 55, y: 58, z: 365, yaw: 0.72, pitch: -0.28 }, hour: 16.5, rain: 0 },
  { id: 'night-rain', pose: { x: 84, y: 14, z: 412, yaw: 0.15, pitch: -0.12 }, hour: 21.5, rain: 0.75 },
]

const PASS_KEYS = [
  'marchVis', 'marchShade', 'gtao', 'froxelFog', 'volClouds',
  'water', 'heroMesh', 'glow', 'taa', 'gi', 'restir',
  'dynShadows', 'clusterLights', 'skyLut', 'sun', 'overlays', 'optics', 'other',
]

export function detectHostId(explicit = arg('host', null)) {
  if (explicit) return explicit
  const h = hostname().toLowerCase()
  if (h.includes('steamdeck') || h.includes('deck')) return 'steamdeck'
  if (h.includes('omarchy') || h.includes('knz')) return 'knz-omarchy'
  return h
}

export function changedShaderRenderFiles(baseRef = arg('base', 'origin/main')) {
  const out = new Set()
  const runGit = (args) => {
    const r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
    if (r.status !== 0) return []
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  }
  for (const f of runGit(['diff', '--name-only', `${baseRef}...HEAD`])) out.add(f)
  for (const f of runGit(['diff', '--name-only'])) out.add(f)
  for (const f of runGit(['diff', '--name-only', '--cached'])) out.add(f)
  return [...out].filter((f) => SHADER_RENDER_PATH_RE.test(f)).sort()
}

export function diffAgainstBaseline(currentCameras, baselineHost, thresholds) {
  const regressions = []
  const rows = []
  const totalPctLim = thresholds?.totalGpuRegressionPct ?? 15
  const passPctLim = thresholds?.passRegressionPct ?? 25
  const minDeltaMs = thresholds?.minDeltaMs ?? 0.5

  for (const cam of CAMERAS) {
    const cur = currentCameras[cam.id]
    const base = baselineHost?.cameras?.[cam.id]
    if (!cur) continue
    if (!base) {
      rows.push({ camera: cam.id, pass: 'totalGpuMs', baseMs: null, curMs: cur.totalGpuMs, deltaMs: null, deltaPct: null })
      continue
    }
    const totalDelta = cur.totalGpuMs - base.totalGpuMs
    const totalPct = base.totalGpuMs > 0.05 ? (totalDelta / base.totalGpuMs) * 100 : 0
    rows.push({ camera: cam.id, pass: 'totalGpuMs', baseMs: base.totalGpuMs, curMs: cur.totalGpuMs, deltaMs: totalDelta, deltaPct: totalPct })
    if (totalDelta > minDeltaMs && totalPct > totalPctLim) {
      regressions.push(`${cam.id}.totalGpuMs: ${base.totalGpuMs.toFixed(2)} -> ${cur.totalGpuMs.toFixed(2)} ms (+${totalDelta.toFixed(2)} ms / +${totalPct.toFixed(1)}%)`)
    }
    for (const k of PASS_KEYS) {
      const cv = Number(cur.passes?.[k] ?? 0)
      const bv = Number(base.passes?.[k] ?? 0)
      if (cv === 0 && bv === 0) continue
      const d = cv - bv
      const pct = bv > 0.05 ? (d / bv) * 100 : 0
      rows.push({ camera: cam.id, pass: k, baseMs: bv, curMs: cv, deltaMs: d, deltaPct: pct })
      if (d > minDeltaMs && pct > passPctLim) {
        regressions.push(`${cam.id}.${k}: ${bv.toFixed(2)} -> ${cv.toFixed(2)} ms (+${d.toFixed(2)} ms / +${pct.toFixed(1)}%)`)
      }
    }
  }
  return { rows, regressions }
}

const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : 0)

async function main() {
  const force = has('force')
  const updateBaseline = has('update-baseline')
  const skipDiff = has('skip-diff')
  const skipSmoke = has('skip-smoke')
  const hostId = detectHostId()

  if (!force && !updateBaseline) {
    const touched = changedShaderRenderFiles()
    if (touched.length === 0) {
      console.log('pre-push-shader-gate: skipped (no shader/render files changed vs origin/main)')
      return
    }
    console.log(`pre-push-shader-gate: ${touched.length} shader/render file(s) changed (${touched.slice(0, 5).join(', ')}${touched.length > 5 ? ', ...' : ''})`)
  }

  const gateT0 = performance.now()
  const failures = []
  const baseline = existsSync(BASELINE_PATH)
    ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
    : { schemaVersion: 1, updatedAt: '', thresholds: { totalGpuRegressionPct: 15, passRegressionPct: 25, minDeltaMs: 0.5 }, hosts: {} }

  const server = await serve()
  let browser = null
  try {
    browser = await chrome()
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => {
      pageErrors.push(String(e))
      console.error('  [pageerror]', String(e))
    })
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('  [console.error]', msg.text())
    })

    const url = `${server.url}/?fly=0&intro=0&sound=0&quality=med&scale=1`
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    try {
      await page.waitForFunction(() => Boolean(window.engine?.pipelines?.loaderDismissed && window.engine?.drawnFrames?.() >= 2), null, { timeout: 30_000 })
    } catch (waitErr) {
      const diag = await page.evaluate(() => ({
        hasEngine: Boolean(window.engine),
        drawnFrames: window.engine?.drawnFrames?.() ?? null,
        pipelines: window.engine?.pipelines ?? null,
        shaders: window.engine?.shaders ?? null,
      })).catch(() => null)
      console.error('  [wait timeout diag]', JSON.stringify(diag))
      throw waitErr
    }

    // ── (a) ~3-5 s warm-tab 3-camera per-pass GPU timestamp diff ───────────────────────────
    const measuredCameras = {}
    if (!skipDiff) {
      const diffT0 = performance.now()
      const gpuInfo = await page.evaluate(async (cameras) => {
        const eng = window.engine
        const results = {}
        const waitFrames = (n) => new Promise((resolve) => {
          let left = n
          const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step) }
          requestAnimationFrame(step)
        })
        for (const cam of cameras) {
          Object.assign(eng.pose, cam.pose)
          if (typeof eng.setHour === 'function') eng.setHour(cam.hour)
          else if (eng.atmos) eng.atmos.hour = cam.hour
          if (eng.march) eng.march.rain = cam.rain
          await waitFrames(10)
          const gp = eng.gpuPassMs ?? null
          const passes = {}
          if (gp) {
            for (const [k, v] of Object.entries(gp)) {
              if (typeof v === 'number' && Number.isFinite(v) && k !== 'totalGpuMs' && k !== 'marchMs' && k !== 'spanMs' && k !== 'stampedPasses') {
                passes[k] = Math.round(v * 100) / 100
              }
            }
          }
          results[cam.id] = {
            supported: Boolean(gp?.supported),
            mode: gp?.mode ?? 'none',
            totalGpuMs: Math.round((gp?.totalGpuMs ?? 0) * 100) / 100,
            marchMs: Math.round((gp?.marchMs ?? 0) * 100) / 100,
            passes,
          }
        }
        return {
          gpu: eng.gpu?.adapter?.info?.description || eng.gpu?.adapter?.info?.device || eng.gpu?.adapter?.info?.vendor || 'webgpu',
          results,
        }
      }, CAMERAS)

      Object.assign(measuredCameras, gpuInfo.results)
      const diffSec = ((performance.now() - diffT0) / 1000).toFixed(2)
      console.log(`\n[a] Warm-tab 3-camera GPU pass diff (${hostId}, ${gpuInfo.gpu}, ${diffSec}s):`)
      for (const cam of CAMERAS) {
        const m = measuredCameras[cam.id]
        console.log(`  ${cam.id.padEnd(11)} totalGpu=${m.totalGpuMs.toFixed(2)} ms  march=${m.marchMs.toFixed(2)} ms  mode=${m.mode}`)
      }

      if (updateBaseline) {
        const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim()
        baseline.updatedAt = new Date().toISOString()
        baseline.hosts[hostId] = {
          updatedAt: baseline.updatedAt,
          commit,
          gpu: gpuInfo.gpu,
          cameras: measuredCameras,
        }
        writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n', 'utf8')
        console.log(`  updated ${BASELINE_PATH} for host "${hostId}"`)
      } else {
        const hostBase = baseline.hosts?.[hostId]
        if (!hostBase) {
          console.log(`  note: no baseline recorded yet for host "${hostId}" (run with --update-baseline to seed)`)
        } else {
          const { regressions } = diffAgainstBaseline(measuredCameras, hostBase, baseline.thresholds)
          if (regressions.length > 0) {
            for (const msg of regressions) {
              console.error(`  FAIL regression: ${msg}`)
              failures.push(`gpu regression: ${msg}`)
            }
          } else {
            console.log(`  ok   within ${baseline.thresholds.totalGpuRegressionPct}% total / ${baseline.thresholds.passRegressionPct}% per-pass thresholds vs ${hostId} baseline`)
          }
        }
      }
    }

    // ── (b) ~10 s scripted First-5-Min smoke burst asserting latePipelineCompiles === 0 ────
    if (!skipSmoke) {
      const smokeT0 = performance.now()
      const smoke = await page.evaluate(async () => {
        const eng = window.engine
        const waitMs = (ms) => new Promise((r) => setTimeout(r, ms))
        const beforeSnap = eng.pipelines

        // 1. Boost / driving motion (sweep camera + speed/daylight)
        Object.assign(eng.pose, { x: 80, y: 12, z: 407, yaw: 0.2, pitch: -0.1 })
        if (eng.march) eng.march.rain = 0
        await waitMs(1200)

        // 2. Explosions + debris + smoke puffs (trigger blast ahead of eye)
        if (typeof eng.replayEdit === 'function') {
          eng.replayEdit({ op: 'strike', at: [800, 120, 3900], radius: 14, spark: true })
        }
        await waitMs(1500)

        // 3. Tracers / weapon shot
        if (typeof eng.replayEdit === 'function') {
          eng.replayEdit({ op: 'shoot', from: [800, 130, 4050], speed: [0, 0, -280], radius: 4 })
        }
        await waitMs(1500)

        // 4. Glass + reflections sweep (turn camera across storefronts/windows)
        for (let i = 0; i < 6; i++) {
          eng.pose.yaw += 0.35
          await waitMs(250)
        }

        // 5. Rain + wet streets + dusk lighting
        if (eng.march) eng.march.rain = 0.85
        await waitMs(1800)
        if (eng.march) eng.march.rain = 0
        await waitMs(600)

        const afterSnap = eng.pipelines
        const recSnap = eng.recorder?.snapshotSync?.({ reason: 'pre-push-smoke' }) ?? null
        const lateEvents = recSnap?.events?.filter((e) => e.kind === 'latePipelineCompile') ?? []
        return {
          beforeSnap,
          afterSnap,
          recorderLateCount: lateEvents.length,
        }
      })

      const smokeSec = ((performance.now() - smokeT0) / 1000).toFixed(2)
      const lateCount = smoke.afterSnap?.latePipelineCompiles ?? -1
      const warmupFrames = smoke.afterSnap?.warmupFrames ?? 0
      const covered = smoke.afterSnap?.warmupCoveredEffects ?? []
      console.log(`\n[b] First-5-Min smoke burst (${smokeSec}s):`)
      console.log(`  warmupFrames=${warmupFrames} covered=[${covered.join(',')}] totalCompiled=${smoke.afterSnap?.totalCompiled ?? 0} latePipelineCompiles=${lateCount}`)
      if (warmupFrames < 2) {
        failures.push(`expected >= 2 hidden warmup frames before loaderDismissed, got ${warmupFrames}`)
      }
      if (lateCount !== 0) {
        console.error('  FAIL latePipelineCompiles > 0:')
        for (const ev of smoke.afterSnap?.lateCompiles ?? []) {
          console.error(`    - ${ev.label} (${ev.shaderId}) mask=${ev.overrideMask} compileMs=${ev.compileMs} elapsedSec=${ev.elapsedSec} mode=${ev.mode} phase=${ev.warmPhase}`)
        }
        failures.push(`latePipelineCompiles === ${lateCount} (expected 0)`)
      } else {
        console.log('  ok   latePipelineCompiles === 0 across boost, tracers, explosions, glass, and rain')
      }
    }

    if (pageErrors.length > 0) {
      for (const e of pageErrors) failures.push(`pageerror: ${e}`)
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.stop()
  }

  const totalSec = ((performance.now() - gateT0) / 1000).toFixed(2)
  if (failures.length > 0) {
    console.error(`\npre-push-shader-gate FAILED in ${totalSec}s:\n  - ${failures.join('\n  - ')}`)
    process.exit(1)
  }
  console.log(`\npre-push-shader-gate PASS (${totalSec}s)`)
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('pre-push-shader-gate crashed:', err)
    process.exit(1)
  })
}
