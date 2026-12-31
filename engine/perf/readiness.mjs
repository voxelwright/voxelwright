// node engine/perf/readiness.mjs list | run [--dist DIR --out DIR --phases 6 --cameras 6] | judge report.json
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

export const READINESS_PHASES = [
  { name: 'day-clear', hour: 13, rain: 0 },
  { name: 'day-rain', hour: 13, rain: 1 },
  { name: 'golden-clear', hour: 17.5, rain: 0 },
  { name: 'dusk-rain', hour: 19, rain: 1 },
  { name: 'night-clear', hour: 22, rain: 0 },
  { name: 'night-rain', hour: 22, rain: 1 },
]
export const READINESS_CAMERAS = ['close', 'far', 'hood', 'bumper', 'seat', 'cinema']
const counts = ['playCompilesStarted', 'latePipelineCompiles', 'coldDraws']

// Each transition holds deltas of the registry's uncapped counters. A short
// smoke sweep is useful evidence, but cannot certify the full 36 transitions.
export function evaluateReadiness({ transitions = [], before, errors = [] }) {
  const missing = new Set(READINESS_PHASES.flatMap(p => READINESS_CAMERAS.map(c => p.name + '/' + c)))
  const totals = { playCompilesStarted: 0, latePipelineCompiles: 0, coldDraws: 0, worstGapMs: 0 }
  const failures = [], reasons = [...errors]
  function add(row, key) {
    const exceeded = []
    for (const field of counts) {
      const value = row[field]
      if (!Number.isSafeInteger(value) || value < 0) reasons.push(key + ': invalid ' + field)
      else {
        totals[field] += value
        if (value) exceeded.push(field)
      }
    }
    if (exceeded.length) failures.push({ phase: row.phase, camera: row.camera, exceeded })
  }
  // Preserve events after loader dismissal and before entering the first view.
  if (before !== undefined) add({ ...before, phase: 'setup', camera: null }, 'setup')
  for (const row of transitions) {
    const key = row.phase + '/' + row.camera
    if (!missing.delete(key)) { reasons.push('duplicate or unknown ' + key); continue }
    if (row.observed === false) reasons.push(key + ' did not reach requested view or weather')
    if (!Number.isFinite(row.worstGapMs) || row.worstGapMs <= 0) reasons.push(key + ': missing frame gap')
    else totals.worstGapMs = Math.max(totals.worstGapMs, row.worstGapMs)
    add(row, key)
  }
  if (missing.size) reasons.push('missing transitions: ' + [...missing].join(', '))
  return { verdict: errors.length ? 'INCOMPLETE' : failures.length ? 'FAIL' : reasons.length ? 'INCOMPLETE' : 'PASS',
    before, transitions, totals, failures, reasons, errors }
}

// The overlay serves page code live. The linked release still owns SF and
// Bay assets, which can predate this branch's inputs.
async function warnStaleBuild(dist, here) {
  try {
    if (!(await lstat(dist)).isSymbolicLink()) return
    const { mtimeMs } = await stat(resolve(dist, 'sf/current.json'))
    const last = execFileSync('git', ['log', '-1', '--format=%ct', '--', 'sf', 'bay'],
      { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    if (Number(last) * 1000 > mtimeMs) {
      console.error('Warning: linked ' + dist + ' predates changes to engine/sf or engine/bay. Pass --dist with a current SF build.')
    }
  } catch { /* Outside a checkout the build age is unknown. The overlay checks required files. */ }
}

// driveRoute normally waits for the end of the street. Let its own stop()
// release the keys and collect route stats as soon as the measurement ends.
export function measurementDriver(page, finished) {
  return {
    evaluate: page.evaluate.bind(page),
    waitForFunction(done, arg, options) {
      return page.waitForFunction(`(${done})() || (${finished})()`, arg, { ...options, polling: 'raf' })
    },
  }
}

// Shared SF session for the three page instruments. Keep Playwright and SF
// setup out of the offline commands. All hooks run before the page modules.
export async function withSF({ dist, route = 'clay', scene = 'drive', init, observePage }, measure) {
  const { here, launchChrome, turn } = await import('../test/kit.mjs')
  const { overlay } = await import('../test/sf-overlay.mjs')
  const { buildPlayGateUrl } = await import('../test/play-verdict.mjs')
  const { bootFailure } = await import('../test/play-census.mjs')
  const { ROUTES, routeQuery, setupRoute, driveRoute } = await import('../test/play-route.mjs')
  const { demolitionShots, prepareDemolition, startDemolition } = await import('../test/demolition-sites.mjs')
  if (!Object.hasOwn(ROUTES, route)) throw Error('unknown route ' + route)
  const shots = scene === 'drive' ? null : demolitionShots(scene)
  const street = ROUTES[route], weather = { hour: 18, rain: 0 }
  const build = resolve(dist ?? process.env.ENGINE_SF_DIST ?? resolve(here, 'dist-sf'))
  await warnStaleBuild(build, here)
  const release = await turn(), errors = []
  let browser, site, page, crashed = false
  const gpuErrors = () => page.evaluate(() => globalThis.__perfGpuErrors?.() ?? [])
  try {
    site = await overlay(build, here)
    browser = await launchChrome()
    page = await browser.newPage({ bypassCSP: true })
    observePage?.(page, site.url)
    page.on('crash', () => { crashed = true; errors.push('renderer crashed') })
    page.on('pageerror', e => errors.push(e.message.slice(0, 300)))
    await page.addInitScript(init)
    const query = shots ? 'arrival=0&first=0&walk=0&at=' + shots[0].eye.map(n => n / 10).join(',') : routeQuery(street, weather)
    await page.goto(buildPlayGateUrl(site.url + '/sf/index.html', { query }).href, { timeout: 120_000 })
    await page.waitForFunction(stationary => document.documentElement.dataset.failed === '1' ||
      (globalThis.engine?.seen?.whole > 0 && engine.pipelines?.loaderDismissed && (stationary || engine.explore || engine.me?.feet)),
    Boolean(shots), { timeout: 120_000 })
    const failure = await page.evaluate(bootFailure)
    if (failure !== null) throw Error('SF failed to start: ' + failure)
    if (await page.evaluate(() => Boolean(engine.explore))) {
      await page.evaluate(() => void engine.explore.go())
      await page.waitForFunction(() => engine.explore.state === 'in' && engine.me.feet, null, { timeout: 90_000 })
    }
    if (shots) {
      await page.evaluate(() => engine.realmControls?.fold?.(true))
      await prepareDemolition(page, shots)
    } else {
      if (!await page.evaluate(() => engine.carSummon?.models?.length)) {
        throw Error('No drivable cars. Pass --dist with a current SF build.')
      }
      await setupRoute(page, street, weather)
    }
    const drive = async (seconds, finished) => {
      const result = await driveRoute(finished ? measurementDriver(page, finished) : page, street, { seconds })
      if (result.error || result.leftCar) errors.push(result.error ?? 'driver left car')
      return result
    }
    const data = await measure({ page, drive, fire: () => page.evaluate(startDemolition, shots), errors })
    errors.push(...await gpuErrors())
    return data
  } catch (error) {
    // A renderer crash can reject the Playwright call before it returns any
    // measurements. Preserve the fault for the offline judge in that case.
    const faults = page && !crashed ? await gpuErrors().catch(() => []) : []
    if (!crashed && !faults.length) throw error
    return { errors: [...errors, ...faults] }
  } finally {
    try { await browser?.close() } finally {
      try { await site?.stop() } finally { release() }
    }
  }
}

// Only count submits for a canvas frame, excluding uploads and readbacks.
export function watchFrames() {
  const texture = GPUCanvasContext.prototype.getCurrentTexture, submit = GPUQueue.prototype.submit
  const faults = []
  const report = message => { if (faults.length < 8) faults.push(message.slice(0, 300)) }
  const adapter = globalThis.GPUAdapter?.prototype
  if (adapter) {
    const request = adapter.requestDevice
    adapter.requestDevice = async function (...args) {
      const device = await request.apply(this, args)
      device.addEventListener('uncapturederror', e => report('GPU error: ' + e.error.message))
      device.lost.then(info => report('GPU device lost: ' + info.reason + ' ' + info.message))
      return device
    }
  }
  globalThis.__perfGpuErrors = () => {
    const recovered = globalThis.engine?.recoveryCount?.() ?? 0
    return recovered > 0 ? [...faults, 'GPU recovery count: ' + recovered] : faults
  }
  let drawing = false
  GPUCanvasContext.prototype.getCurrentTexture = function (...args) {
    const result = texture.apply(this, args)
    // The HUD minimap owns a second WebGPU canvas on the same queue.
    if (typeof document === 'undefined' || this.canvas === document.querySelector('body > canvas')) drawing = true
    return result
  }
  GPUQueue.prototype.submit = function (...args) {
    const result = submit.apply(this, args)
    if (drawing) {
      drawing = false
      globalThis.__perfFrame?.(performance.now())
    }
    return result
  }
}

function sweep({ phases, cameras }) {
  const e = globalThis.engine, a = e.alive
  const snapshot = (p = e.pipelines) => ({
    playCompilesStarted: p.playCompilesStarted, latePipelineCompiles: p.latePipelineCompiles, coldDraws: p.coldDrawCount,
  })
  const transitions = []
  let before
  const targets = phases.flatMap(p => cameras.map(camera => ({ ...p, camera })))
  a.setSeat(true)
  let previous, last, frames, worstGapMs, target
  function change() {
    target = targets.shift()
    frames = worstGapMs = 0
    e.hour = target.hour
    e.rain = target.rain
    if (a.inside !== (target.camera === 'seat')) a.view(target.camera === 'seat')
    if (!a.inside) a.driveCam?.setMode(target.camera)
  }
  // Include the gap from the frame just before switching. Change after
  // submission so each counter delta belongs to exactly one window.
  globalThis.__perfFrame = now => {
    if (last === undefined) { before = previous = snapshot(); last = now; change(); return }
    worstGapMs = Math.max(worstGapMs, now - last)
    last = now
    if (++frames < 24) return
    const registry = e.pipelines, current = snapshot(registry)
    const camera = a.inside ? 'seat' : a.telemetry?.cam
    const observed = Boolean(a.riding && camera === target.camera &&
      Math.abs(e.hour - target.hour) < .12 && Math.abs(e.rain - target.rain) < .05)
    const row = { phase: target.name, camera: target.camera, observed, actual: { camera, hour: e.hour, rain: e.rain }, worstGapMs, frames }
    for (const key of Object.keys(current)) row[key] = current[key] - previous[key]
    // Label lists are bounded in the registry. Keep the uncapped counts above.
    if (row.coldDraws) row.coldDrawLabels = registry.coldDrawLabels.slice(previous.coldDraws)
    if (row.playCompilesStarted) row.playCompileLabels = registry.playCompileLabels.slice(previous.playCompilesStarted)
    if (row.latePipelineCompiles) row.lateCompiles = registry.lateCompiles.slice(-row.latePipelineCompiles)
    transitions.push(row)
    previous = current
    if (targets.length) change()
    else {
      globalThis.__perfFrame = null
      globalThis.__readiness = { before, transitions }
    }
  }
}

export function readinessInitScript() {
  return '(' + watchFrames + ')(); globalThis.__startSweep = ' + sweep
}

const round = (n, digits = 1) => Number.isFinite(n) ? Number(n.toFixed(digits)) : n

// Flat rows for console.table, which prints a nested object as [Object].
// Only the terminal view is rounded. report.json and --json keep raw values.
export function formatTransitionTable(transitions = []) {
  const join = list => (list ?? []).join(', ')
  return transitions.map(t => ({
    phase: t.phase, camera: t.camera, observed: t.observed,
    // What the page showed instead of the requested view or weather.
    actual: t.observed === false && t.actual
      ? `${t.actual.camera ?? 'none'} h=${round(t.actual.hour, 2)} r=${round(t.actual.rain, 2)}` : '',
    playCompilesStarted: t.playCompilesStarted, latePipelineCompiles: t.latePipelineCompiles, coldDraws: t.coldDraws,
    worstGapMs: round(t.worstGapMs), frames: t.frames,
    coldDrawLabels: join(t.coldDrawLabels), playCompileLabels: join(t.playCompileLabels),
    lateCompiles: join(t.lateCompiles?.map(c => `${c.label} ${round(c.compileMs)} ms`)),
  }))
}

const usage = `node engine/perf/readiness.mjs <command> [--json]
  list
  run [--dist DIR] [--out DIR] [--phases 6] [--cameras 6]
  judge <report.json>
Run writes DIR/report.json when --out is supplied. Each transition covers
24 submitted frames. A pass requires all 36 views and zero compile starts,
late pipeline compiles and cold draws. Exit 1 for FAIL, 2 for INCOMPLETE.`
async function main() {
  const str = { type: 'string' }
  const { values: opts, positionals: args } = parseArgs({ allowPositionals: true, options: {
    dist: str, out: str, phases: str, cameras: str, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  const [command, path] = args
  if (opts.help) return console.log(usage)
  if (command === 'list' && args.length === 1) {
    if (opts.json) return console.log(JSON.stringify({ phases: READINESS_PHASES, cameras: READINESS_CAMERAS }))
    console.table(READINESS_PHASES)
    return console.log(READINESS_CAMERAS.join(', '))
  }
  let report
  if (command === 'judge' && args.length === 2) report = evaluateReadiness(JSON.parse(await readFile(path, 'utf8')))
  else if (command === 'run' && args.length === 1) {
    const subset = (all, n = 6) => {
      if (!Number.isInteger(+n) || +n < 1 || +n > all.length) throw Error(usage)
      return all.slice(0, +n)
    }
    const phases = subset(READINESS_PHASES, opts.phases), cameras = subset(READINESS_CAMERAS, opts.cameras)
    const data = await withSF({ dist: opts.dist, init: { content: readinessInitScript() } }, async ({ page, drive, errors }) => {
      await page.evaluate(options => globalThis.__startSweep(options), { phases, cameras })
      const finished = () => globalThis.__readiness !== undefined || globalThis.__perfGpuErrors().length > 0
      const [route] = await Promise.all([drive(90, finished), page.waitForFunction(finished, null, { timeout: 90_000, polling: 100 })])
      return { ...await page.evaluate(() => globalThis.__readiness), errors, route }
    })
    report = { ...evaluateReadiness(data), route: data.route }
    if (opts.out) {
      await mkdir(opts.out, { recursive: true })
      await writeFile(resolve(opts.out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  } else throw Error(usage)
  if (opts.json) console.log(JSON.stringify(report))
  else {
    console.table(formatTransitionTable(report.transitions))
    console.log(report.verdict, { ...report.totals, worstGapMs: round(report.totals.worstGapMs) }, report.failures, report.reasons)
  }
  process.exitCode = report.verdict === 'PASS' ? 0 : report.verdict === 'FAIL' ? 1 : 2
}

if (import.meta.main) main().catch(error => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }))
  else console.error(error.message)
  process.exitCode = 2
})
