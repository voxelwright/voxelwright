// The Intel driver's own account of the core shaders (#1880): instructions, spills and fills of `marchShade`,
// `marchVis`, the TAA passes and the smoke as Mesa's ANV compiles them, against engine/shader-isa-baseline.json.
//
//   node test/shader-isa.mjs [--keep-log dir] [--only "march-shade day med"] [--record] [--json file] [--jobs 3] [--trace-sun]
//
// Each variant is built the way the page builds it (MarchState, createLayouts, shadeCode, visCode, createTaa) and
// compiled alone in a browser of its own, so the driver's lines belong to it. Needs a Linux host with Mesa's Intel
// driver; anywhere else it says so and passes. On Intel, a variant that prints nothing fails: a driver cache hit or
// a lost environment must not switch the check off. `--record` writes the baseline, after two identical captures.
// `--trace-sun` compiles the ray to the sun into the shade (what #1914 removed) to show the check fails on it.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { arg, CHROME, has, launchChrome, loadPlaywright, serve, turn } from './kit.mjs'
import { KEEP_LINE, TOLERANCE, compareIsa, improvements, isIntelMesa, parseIsa, summarise } from './shader-isa-lib.mjs'

const BASELINE = new URL('../shader-isa-baseline.json', import.meta.url)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** A cold night shade takes a minute on integrated graphics; ten is a hang. */
const COMPILE_LIMIT_S = 600

/**
 * The groups: each is compiled in a browser of its own, one pipeline at a time, and the variants are the pipelines
 * it makes (named by label). `expect` is what must come out; a name with no driver block fails on Intel.
 */
const GROUPS = {
  'march-shade day min': { kind: 'shade', tier: 'min', night: false, expect: { 'march-shade day min': 'fragment' } },
  'march-shade night min': { kind: 'shade', tier: 'min', night: true, expect: { 'march-shade night min': 'fragment' } },
  'march-shade day med': { kind: 'shade', tier: 'med', night: false, expect: { 'march-shade day med': 'fragment' } },
  'march-shade night med': { kind: 'shade', tier: 'med', night: true, expect: { 'march-shade night med': 'fragment' } },
  // The live sky empties the sun maps every minute, so on a desk the ray to the sun is compiled in (shadeVariant).
  'march-shade day med live-sun': { kind: 'shade', tier: 'med', night: false, liveSun: true, expect: { 'march-shade day med live-sun': 'fragment' } },
  'march-vis': { kind: 'vis', tier: 'med', expect: { 'march-vis warp': 'compute', 'march-vis far warp': 'compute' } },
  'taa': {
    kind: 'taa',
    expect: Object.fromEntries(['taa-resolve', 'fsr-easu', 'fsr-rcas', 'taa-interp-dilate', 'taa-interp-frame', 'taa-prepare', 'taa-accumulate'].map((n) => [n, 'compute'])),
  },
  // Smoke is drawn a dozen screens deep by someone standing in it, so what a pixel of it runs is paid twelve times (#1878).
  'puffs': { kind: 'puffs', expect: { 'puffs': 'fragment', 'puffs-react': 'fragment' } },
}

/**
 * In the page: build one group, compiling pipelines one at a time. The driver prints from several threads, so two
 * compiles at once would swap their header and statistics lines; `window.settle(name, stage)` (Node) waits until the
 * driver has written what the pipeline just compiled, and attributes it to the name.
 */
async function build({ spec, traceSun }) {
  if (!navigator.gpu) return { none: 'no navigator.gpu in this browser' }
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) return { none: 'no WebGPU adapter' }
  const info = { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description }
  if (spec.kind === 'probe') return { info }
  const features = [...adapter.features].filter((f) => /shader-f16|float32|rg11b10|timestamp|subgroups/.test(f))
  const limits = {}
  for (const k in adapter.limits) limits[k] = adapter.limits[k]
  const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: limits })
  const errors = []
  device.onuncapturederror = (e) => errors.push(String(e.error.message).slice(0, 400))
  // One at a time, in order, each settled before the next starts.
  let chain = Promise.resolve()
  const serial = (proto, name, stage) => {
    const real = proto[name]
    proto[name] = function (desc) {
      const run = chain.then(async () => { const pipeline = await real.call(this, desc); await window.settle(desc.label || '(unlabeled)', stage); return pipeline })
      chain = run.catch(() => {})
      return run
    }
  }
  serial(GPUDevice.prototype, 'createComputePipelineAsync', 'compute')
  serial(GPUDevice.prototype, 'createRenderPipelineAsync', 'fragment')
  const out = { info, errors, built: '' }
  if (spec.kind === 'taa') {
    const { createTaa } = await import('/page/taa.ts')
    await createTaa(device, [1920, 1080], {})
    await chain
    out.built = 'createTaa(1920x1080)'
    return out
  }
  if (spec.kind === 'puffs') {
    const { puffs } = await import('/page/puffs.ts')
    await puffs(device, 'rgba16float')
    await chain
    out.built = 'puffs(rgba16float)'
    return out
  }
  const [{ MarchState }, pipelines, { QUALITY_SPECS }, { WATER_CAUSTICS_WGSL, waterCausticsBinding }] = await Promise.all([
    import('/page/march/state.ts'), import('/page/march/pipelines.ts'), import('/page/perf-mode.ts'), import('/page/water.ts'),
  ])
  const q = QUALITY_SPECS[spec.tier]
  const st = new MarchState()
  st.device = device
  st.format = 'rgba16float'
  st.hasCompute = true
  st.behind = false
  st.isPhone = false; st.inlineRefl = true
  st.canF16 = device.features.has('shader-f16')
  st.canGroundTrails = true
  st.WATER_CAUSTICS_WGSL = WATER_CAUSTICS_WGSL
  st.waterCausticsBinding = waterCausticsBinding
  // What march.ts sets from the quality tier, for the realm's world: a surveyed city of bricks, as San Francisco's.
  st.gtaoWanted = !!q.gtao
  st.giOn = !!q.gi
  st.fastShadeOn = !!q.fastShade
  st.autotileOn = !q.fastShade && !!q.autotile
  st.splitReflOn = false
  st.brickSurfaceEnabled = true
  st.groundTrailsEnabled = true
  st.foliageShadeEnabled = true
  st.foliageWarpEnabled = true
  st.upperWindowEnabled = true
  st.layeredAsphaltEnabled = true
  st.podiumBoot = false
  st.liveSun = !!spec.liveSun || traceSun
  st.shadeExtraConstants = {}
  st.visExtraConstants = {}
  st.reflExtraConstants = {}
  st.world = {
    stride: 1024,
    levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] })),
    options: { grid: [16, 8, 16], fine: 0, bricks: true, surveyedWalls: true, fineSun: false },
  }
  const [{ GLOBALS, HANDOVER, EDITED, GLASS }, { LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }] = await Promise.all([
    import('/page/march/wgsl-lib.ts'), import('/page/march/config.ts'),
  ])
  st.traceDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }
  pipelines.createLayouts(st)
  const mods = await pipelines.buildModules(st, undefined, undefined, { all: false })
  if (spec.kind === 'vis') {
    await pipelines.makeVisPipeline(st, mods.visMod, !!q.mirrors, false, false, true)
    await pipelines.makeVisPipeline(st, mods.visMod, !!q.mirrors, true, false, true)
    out.built = `march-vis mirrors=${!!q.mirrors}, near and far, foliage warp`
  } else {
    st.shadeModNow = mods.shadeMod
    const s = pipelines.shadeVariant(st, {
      mirrors: !!q.mirrors, night: spec.night,
      useGtao: !!q.gtao, useCluster: spec.night, occ: spec.night, useGi: spec.night && !!q.gi,
    })
    const got = pipelines.requireShade(st, s)
    await device.queue.onSubmittedWorkDone()
    await window.settle(spec.name, 'fragment')
    out.built = `march-shade ${got.key}, sun ray ${s.traceSun ? 'compiled in' : 'left to the sun maps'}`
  }
  await chain
  return out
}

/** A browser of the system's Chromium whose stderr, where Mesa prints, is cut down to the statistics lines and kept. */
async function launch(dir, log) {
  const wrapper = join(dir, 'chrome-isa.sh')
  if (!existsSync(wrapper)) {
    writeFileSync(wrapper, `#!/bin/bash\nexec "$CHROME_REAL" "$@" 2> >(grep -a -i --line-buffered -E '${KEEP_LINE}' >> "$ISA_LOG")\n`)
    chmodSync(wrapper, 0o755)
  }
  const { channel, ...rest } = CHROME
  const real = rest.executablePath ?? (await loadPlaywright()).chromium.executablePath()
  return launchChrome({
    ...rest,
    args: [...rest.args, '--disable-gpu-watchdog'],
    executablePath: wrapper,
    env: { ...process.env, INTEL_DEBUG: 'fs,cs', MESA_SHADER_CACHE_DISABLE: 'true', ISA_LOG: log, CHROME_REAL: real },
  })
}

/** Best effort: what the Vulkan driver calls itself, so a baseline can say which compiler made its numbers. */
function driverText() {
  const r = spawnSync('vulkaninfo', ['--summary'], { encoding: 'utf8', timeout: 20e3 })
  const pick = (key) => new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm').exec(r.stdout ?? '')?.[1]?.trim()
  const parts = [pick('deviceName'), pick('driverName'), pick('driverInfo')].filter(Boolean)
  return parts.length ? parts.join(' / ') : 'unknown (vulkaninfo not available)'
}

/** Compiles one group in a browser of its own. Returns what the page built and, by pipeline name, what the driver printed for it. */
async function capture(name, spec, base, { traceSun }) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-'))
  const log = join(dir, 'isa.log')
  writeFileSync(log, '')
  let browser
  try {
    browser = await launch(dir, log)
    writeFileSync(log, '')   // what the driver printed while launchChrome warmed the adapter is not this group's
    const page = await browser.newPage()
    page.setDefaultTimeout(600e3)
    const found = {}
    let seen = 0
    // Waits for the driver's lines to settle after a compile, then takes the blocks that arrived since the last.
    await page.exposeFunction('settle', async (pipeline, stage) => {
      let last = -1, still = 0
      for (let i = 0; i < 240 && still < 3; i++) {
        await sleep(250)
        const size = statSync(log).size
        const fresh = parseIsa(readFileSync(log, 'utf8')).slice(seen).filter((b) => b.stage === stage && Object.keys(b.simd).length)
        still = size === last && fresh.length ? still + 1 : 0
        last = size
      }
      const all = parseIsa(readFileSync(log, 'utf8'))
      const fresh = all.slice(seen).filter((b) => b.stage === stage)
      seen = all.length
      // A fragment shader's compile is the big one; Chromium's own small compositor shaders may sit beside it.
      const mine = stage === 'fragment' ? fresh.sort((a, b) => Math.max(...Object.values(b.simd).map((v) => v.instructions), 0) - Math.max(...Object.values(a.simd).map((v) => v.instructions), 0)).slice(0, 1) : fresh
      found[pipeline] = summarise(mine, stage)
    })
    const harness = `${base}/shader-isa-harness.html`
    await page.route(harness, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>shader-isa</title>' }))
    await page.goto(harness)
    const result = await Promise.race([
      page.evaluate(build, { spec: { ...spec, name }, traceSun }),
      new Promise((_, no) => setTimeout(() => no(new Error(`${name} did not finish compiling in ${COMPILE_LIMIT_S} s`)), COMPILE_LIMIT_S * 1e3).unref()),
    ])
    if (keep) copyFileSync(log, join(keep, `${name.replace(/\W+/g, '-')}.log`))
    return { ...result, found, chrome: browser.version() }
  } finally {
    await browser?.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
}

const only = has('only') ? arg('only', '').split(',').map((s) => s.trim()).filter(Boolean) : null
const names = only ?? Object.keys(GROUPS)
const unknown = names.filter((n) => !GROUPS[n])
if (unknown.length) { console.error(`unknown group: ${unknown.join(', ')}\nknown: ${Object.keys(GROUPS).join(', ')}`); process.exit(2) }
const keep = has('keep-log') ? arg('keep-log', '') : null
const record = has('record'), traceSun = has('trace-sun'), json = has('json') ? arg('json', '') : null

if (process.platform !== 'linux') { console.log('skip shader-isa: the Intel driver statistics are read from Mesa on Linux'); process.exit(0) }
const back = await turn()
const server = await serve('/dev/null')
let failed = false
/** A way out from inside the `try`, so that the server and the GPU turn are given back (process.exit would skip the `finally`). */
class Exit { constructor(code) { this.code = code } }
let exitCode = null
const say = (...a) => console.log(...a)
try {
  const probeDir = mkdtempSync(join(tmpdir(), 'vw-isa-'))
  const probeLog = join(probeDir, 'isa.log')
  writeFileSync(probeLog, '')
  let probe
  try {
    const browser = await launch(probeDir, probeLog)
    try {
      const page = await browser.newPage()
      const harness = `${server.url}/shader-isa-harness.html`
      await page.route(harness, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>shader-isa</title>' }))
      await page.goto(harness)
      probe = await page.evaluate(build, { spec: { kind: 'probe' }, traceSun: false })
    } finally { await browser.close().catch(() => {}) }
  } finally { rmSync(probeDir, { recursive: true, force: true }) }
  if (!probe?.info) { console.log(`skip shader-isa: ${probe?.none ?? 'no WebGPU adapter'} in headless Chromium`); throw new Exit(0) }
  if (!isIntelMesa(probe.info)) { console.log(`skip shader-isa: the adapter is ${probe.info.vendor || 'unknown'}, not Intel on Mesa, so there is no driver statistic to read`); throw new Exit(0) }

  const jobs = Math.max(1, Number(arg('jobs', '3')))
  const t0 = Date.now()
  /** Every group once: the variants by pipeline name, and what is wrong with the capture itself. */
  const sweep = async () => {
    const queue = [...names]
    const groups = {}
    await Promise.all(Array.from({ length: jobs }, async () => {
      while (queue.length) {
        const name = queue.shift()
        try {
          groups[name] = await capture(name, GROUPS[name], server.url, { traceSun })
          say(`  compiled ${name} in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${groups[name].built}`)
        } catch (e) { groups[name] = { error: String(e.message).split('\n')[0].slice(0, 300), found: {}, errors: [] } }
      }
    }))
    // Every name a group promised is there, with a driver block or with a reason it is not.
    const now = {}, missing = []
    for (const name of names) {
      const g = groups[name]
      if (g.error) { missing.push(`${name}: the page failed: ${g.error}`); continue }
      if (g.errors?.length) missing.push(`${name}: WebGPU errors: ${g.errors.join(' | ')}`)
      for (const [pipeline, stage] of Object.entries(GROUPS[name].expect)) {
        const rec = g.found[pipeline]
        if (!rec || !rec.shaders) missing.push(`${pipeline}: the driver printed no ${stage} statistics (a driver cache hit, or INTEL_DEBUG lost on the way to the GPU process)`)
        else now[pipeline] = { ...rec, config: g.built }
      }
    }
    return { groups, now, missing }
  }
  let { groups, now, missing } = await sweep()
  // A baseline is only a floor if the capture is repeatable: record twice and refuse when the two differ.
  if (record && !missing.length) {
    const again = await sweep()
    missing.push(...again.missing)
    for (const [k, v] of Object.entries(now)) if (JSON.stringify(v.simd) !== JSON.stringify(again.now[k]?.simd)) missing.push(`${k}: two captures differ (${JSON.stringify(v.simd)} against ${JSON.stringify(again.now[k]?.simd)})`)
  }
  const fingerprint = { gpu: probe.info.architecture, driver: driverText(), chrome: Object.values(groups).find((g) => g.chrome)?.chrome ?? 'unknown' }

  if (json) writeFileSync(json, JSON.stringify({ fingerprint, variants: now, problems: missing }, null, 2) + '\n')
  if (record) {
    if (missing.length || traceSun) { console.error(`not recording: ${traceSun ? '--trace-sun was on; ' : ''}${missing.join('; ')}`); failed = true }
    else {
      const old = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : { variants: {} }
      if (only && old.fingerprint && JSON.stringify(old.fingerprint) !== JSON.stringify(fingerprint)) { console.error('not recording part of a baseline made by another driver or browser: run --record for every group'); throw new Exit(1) }
      const variants = { ...(only ? old.variants : {}), ...now }
      writeFileSync(BASELINE, JSON.stringify({ issue: 1880, fingerprint, tolerance: TOLERANCE, variants }, null, 2) + '\n')
      say(`recorded ${Object.keys(now).length} variants in engine/shader-isa-baseline.json (${fingerprint.gpu}, ${fingerprint.driver})`)
    }
  } else {
    if (!existsSync(BASELINE)) { console.log('FAIL shader-isa: engine/shader-isa-baseline.json is missing: run node test/shader-isa.mjs --record on the Intel host'); throw new Exit(1) }
    const base = JSON.parse(readFileSync(BASELINE, 'utf8'))
    if (base.fingerprint.gpu !== fingerprint.gpu) { console.log(`skip shader-isa: the baseline is for ${base.fingerprint.gpu}, this GPU is ${fingerprint.gpu}`); throw new Exit(0) }
    const tol = { ...TOLERANCE, ...base.tolerance }
    const moved = base.fingerprint.driver !== fingerprint.driver ? ` (the baseline was recorded with ${base.fingerprint.driver}; this is ${fingerprint.driver}: if the compiler moved the numbers, run with --record and say so)` : ''
    for (const m of missing) { say(`FAIL ${m}`); failed = true }
    for (const name of names) for (const pipeline of Object.keys(GROUPS[name].expect)) {
      const was = base.variants[pipeline], rec = now[pipeline]
      if (!rec) continue
      if (!was) { say(`FAIL ${pipeline}: no baseline (run --record)`); failed = true; continue }
      const problems = compareIsa(was, rec, tol)
      const short = Object.entries(rec.simd).map(([w, v]) => `SIMD${w} ${v.instructions} instr, ${v.spills}:${v.fills} spills:fills`).join('; ')
      if (problems.length) { failed = true; say(`FAIL ${pipeline}: ${problems.join('; ')}${moved}\n       now: ${short}`) }
      else { say(`  ok  ${pipeline}: ${short}`); for (const w of improvements(was, rec, tol)) say(`      smaller than the baseline, record it: ${w}`) }
    }
  }
} catch (e) {
  if (!(e instanceof Exit)) throw e
  exitCode = e.code
} finally {
  server.stop()
  back()
}
if (exitCode === null && failed && !record) console.log('shader-isa: the compiled shader got worse on this driver (or no statistic could be read). Not a timing: the driver counts them.')
process.exit(exitCode ?? (failed ? 1 : 0))
