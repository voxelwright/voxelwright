// Phone-emulated Report JSON & unclean_exit session replayer with memory profiling (#255).
//
// Reuses `engine/replay.mjs` (`readUncleanExit`, `formatUncleanExit`, `replayKeyframes`,
// `replayUncleanExit`) and `engine/test/phone-memory.mjs` (`launchPhoneSession`, `BUDGET`) to
// re-drive recorded player sessions (keyframes: pose, mode, input/stick, ride, blasts, crashes)
// AND `unclean_exit` crash breadcrumbs (`previousCrash`) on the phone tier (440x755 @3x, high),
// measuring Wasm, JS heap + backing, GPU buffers & textures, canvases, and RSS along the way.
//
//   node test/replay-session.mjs [report.json ...] [--all] [--dist dist-sf] [--speed 1] [--guard] [--out DIR] [--headed]
//
// With no report path (or `--all`), replays every anonymized fixture under `test/fixtures/sessions/`.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, has, here } from './kit.mjs'
import { formatUncleanExit, readUncleanExit, replayKeyframes, replayUncleanExit } from '../replay.mjs'
import {
  asciiSeries,
  BUDGET,
  evaluatePhoneBudget,
  launchPhoneSession,
  mb,
  printSummaryTable,
  sleep,
  summarizeSamples,
  writePlotArtifacts,
} from './phone-memory.mjs'

export { BUDGET }

export const FIXTURES_DIR = join(here, 'test', 'fixtures', 'sessions')

/** Lists all anonymized session fixture JSON files in `engine/test/fixtures/sessions/`. */
export function listSessionFixtures() {
  if (!existsSync(FIXTURES_DIR)) return []
  return readdirSync(FIXTURES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => join(FIXTURES_DIR, f))
}

/**
 * Replays one Report JSON file (keyframes and/or `previousCrash` breadcrumb) in a fresh
 * phone-emulated Chrome session, tracking memory against the single-owner `BUDGET`.
 */
export async function replaySessionOnPhone(bundlePath, options = {}) {
  const absPath = resolve(bundlePath)
  const bundle = JSON.parse(readFileSync(absPath, 'utf8'))
  const name = basename(absPath, '.json')
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-replay-session-${name}-${Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  const unclean = readUncleanExit(bundle)
  const kfs = Array.isArray(bundle.keyframes) ? bundle.keyframes : []
  console.log(`\n=== Session replay: ${name} (${kfs.length} keyframes, ${(bundle.edits || []).length} edits, unclean_exit=${Boolean(unclean)}) ===`)
  if (bundle.feedback?.message) console.log(`  label: ${bundle.feedback.message}`)
  if (unclean) for (const line of formatUncleanExit(unclean)) console.log(line)

  const session = await launchPhoneSession({
    dist: options.dist ?? 'dist-sf',
    url: options.url,
    out: outDir,
    headed: Boolean(options.headed),
  })

  const onSig = () => void session.close().finally(() => process.exit(1))
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

  try {
    session.startSampler(1000)
    const device = await session.openSf({ enterCity: true })
    const before = session.samples.at(-1)

    let keyframeResult = null
    if (kfs.length > 0) {
      session.state.phase = 'keyframes'
      session.state.action = `replay:${name}:keyframes`
      keyframeResult = await replayKeyframes(session.page, bundle, {
        speed: Number(options.speed ?? 1),
        maxFrames: options.maxFrames ? Number(options.maxFrames) : kfs.length,
        onKeyframe: (i, kf) => {
          session.state.phase = `kf ${i + 1}/${kfs.length} ${kf.mode}`
          session.state.action = `kf:${kf.mode}${kf.ride?.name ? `:${kf.ride.name}` : ''}`
        },
      })
      session.say(session.samples.at(-1))
      console.log(`  keyframes replayed: ${keyframeResult.replayedFrames} frames, modes=${JSON.stringify(keyframeResult.modeCounts)}, edits=${keyframeResult.editsReplayed}, blasts=${keyframeResult.blastsReplayed}, crashes=${keyframeResult.crashesReplayed}`)
    }

    let uncleanResult = null
    if (unclean) {
      session.state.phase = 'unclean_exit'
      session.state.action = `replay:${name}:unclean_exit`
      uncleanResult = await replayUncleanExit(session.page, unclean, {
        onEvent: (ev) => {
          session.state.phase = `crash:${ev.kind}`
          session.state.action = `crash_event:${ev.kind}`
        },
      })
      session.say(session.samples.at(-1))
      console.log(`  unclean_exit replayed: ${uncleanResult.eventsReplayed} events at pos=${JSON.stringify(uncleanResult.pos)} mode=${uncleanResult.mode}`)
    }

    if (session.deviceLost518) throw new Error('Mac Metal Code=518 device loss detected — aborting')

    // Settle after replay
    session.state.phase = 'settling'
    session.state.action = 'settling'
    await session.page.evaluate(() => {
      const e = globalThis.engine
      if (e?.map?.open) e.map.toggle(false)
      if (e?.alive?.riding) e.alive.mount(null)
      e?.realmControls?.fold?.(true)
    }).catch(() => {})
    await sleep(15_000)
    await session.mark('settled', 'settled')

    await session.stopSampler()
    const top = await session.readTopGpu(16)
    const told = await session.readTold()
    const rows = summarizeSamples(session.samples, before)

    printSummaryTable(rows)
    console.log('\nMemory vs time:')
    for (const line of asciiSeries(session.samples, { xKey: 't', xLabel: 'time', buckets: 8 })) console.log(line)

    const last = session.samples.at(-1)
    const summary = {
      scenario: 'replay-session',
      fixture: name,
      bundlePath: absPath,
      keyframeResult,
      uncleanResult,
      device,
      told,
      errors: session.errors,
      consoleErrors: session.consoleErrors.slice(0, 20),
      rows,
      gpuPeak: session.gpuPeak,
      top,
      workers: last?.perWorker ?? [],
      budget: BUDGET,
    }
    writeFileSync(join(outDir, 'samples.jsonl'), session.samples.map((s) => JSON.stringify(s)).join('\n') + '\n')
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
    writePlotArtifacts(outDir, session.samples)
    console.log(`written to ${outDir}`)

    const verdict = evaluatePhoneBudget({
      rows,
      workers: summary.workers,
      told,
      errors: session.errors,
      checkTotal: true,
      checkSettled: true,
      checkDriveGrowth: false,
      checkAnomalies: false,
    })

    // Verify something was actually replayed and zero replay steps threw (#393)
    const didReplay = (keyframeResult?.replayedFrames ?? 0) > 0 || Boolean(uncleanResult?.replayed)
    if (!didReplay) {
      const msg = 'bundle contained neither keyframes nor previousCrash breadcrumb to replay'
      console.log(`  FAIL ${msg}`)
      verdict.failures.push(msg)
      verdict.ok = false
    }
    const failedSteps = (keyframeResult?.failedSteps ?? 0) + (uncleanResult?.failedSteps ?? 0)
    if (failedSteps > 0) {
      const firstErr = keyframeResult?.firstError || uncleanResult?.firstError || 'unknown error'
      const msg = `replay had ${failedSteps} failed step(s) (first: ${firstErr})`
      console.log(`  FAIL ${msg}`)
      verdict.failures.push(msg)
      verdict.ok = false
    }

    return { name, ok: verdict.ok, failures: verdict.failures, summary, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await session.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const guard = has('guard')
  const flagTakesValue = new Set(['--dist', '--url', '--out', '--speed', '--max-frames'])
  const positional = []
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]
    if (flagTakesValue.has(a)) { i++; continue }
    if (a.startsWith('--')) continue
    positional.push(a)
  }

  const targets = positional.length && !has('all') ? positional : listSessionFixtures()
  if (!targets.length) {
    console.error(`No session files given and no fixtures found in ${FIXTURES_DIR}`)
    process.exit(2)
  }

  const outRoot = arg('out', '') ? resolve(arg('out', '')) : resolve(join(tmpdir(), `voxelwright-replay-sessions-${Date.now()}`))
  mkdirSync(outRoot, { recursive: true })

  const results = []
  for (const file of targets) {
    const subOut = targets.length === 1 ? outRoot : join(outRoot, basename(file, '.json'))
    const r = await replaySessionOnPhone(file, {
      dist: arg('dist', 'dist-sf'),
      url: arg('url', ''),
      speed: Number(arg('speed', '1')),
      maxFrames: arg('max-frames', '') ? Number(arg('max-frames', '')) : undefined,
      out: subOut,
      headed: has('headed'),
    })
    results.push(r)
  }

  const summary = {
    scenario: 'replay-session-suite',
    ok: results.every((r) => r.ok),
    budget: BUDGET,
    sessions: results.map((r) => ({
      name: r.name,
      ok: r.ok,
      errors: r.summary.errors,
      totalPeakMb: Number(mb(r.summary.rows.totalBytes?.most)),
      wasmPeakMb: Number(mb(r.summary.rows.wasm?.most)),
      jsPeakMb: Number(mb(r.summary.rows.js?.most)),
      gpuPeakMb: Number(mb(r.summary.rows.gpuBytes?.most)),
      rssPeakMb: Number(mb(r.summary.rows.rendererRss?.most)),
      peakAction: r.summary.rows.totalBytes?.mostAction ?? null,
      failures: r.failures,
    })),
  }
  writeFileSync(join(outRoot, 'replay-suite-summary.json'), JSON.stringify(summary, null, 2))

  console.log('\n=== Session replay summary ===')
  for (const s of summary.sessions) {
    console.log(`  ${s.ok ? 'ok  ' : 'OVER'} ${s.name.padEnd(26)} total ${String(s.totalPeakMb).padStart(6)} MB  wasm ${String(s.wasmPeakMb).padStart(6)}  js ${String(s.jsPeakMb).padStart(6)}  gpu ${String(s.gpuPeakMb).padStart(6)}  rss ${String(s.rssPeakMb).padStart(6)}  errors=${s.errors.length}  (${s.peakAction})`)
  }

  const anyErrors = results.some((r) => r.summary.errors.length > 0)
  if ((guard || anyErrors) && !summary.ok) {
    console.error(`FAILED\n  ${results.flatMap((r) => r.failures.map((f) => `[${r.name}] ${f}`)).join('\n  ')}`)
    process.exit(1)
  }
  console.log(`replay-session: ${summary.ok ? 'ok' : 'over phone budget (reported)'}`)
  process.exit(0)
}
