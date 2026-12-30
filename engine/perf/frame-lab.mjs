// Run from a linked worktree with the usual engine core build and SF release.
import { spawnSync } from 'node:child_process'
import { lstatSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { abba, clockDriftWarning, matrixFor, pairedStats, runMatrix, validateMatrix } from './frame-lab-lib.mjs'

const ENGINE_DIR = fileURLToPath(new URL('..', import.meta.url))

export const VIEWS = Object.freeze({
  'clay-calm': Object.freeze({ at: [51992.5, null, 66891], look: [80.6, -3], above: 3, size: '1920x1080' }),
  'clay-wide': Object.freeze({ at: [51992.5, null, 66891], look: [80.6, -12], above: 15, size: '3384x1289' }),
  tower: Object.freeze({ at: [52008, 190, 67056], look: [100, -10], size: '1920x1080' }),
})

export function defaultSizeForView(view = 'clay-calm') {
  const preset = VIEWS[view]
  if (!preset) throw Error('Unknown view ' + view)
  return preset.size
}

function checkGitStaleness({ engineDir, paths, targetMtimeMs, spawn }) {
  let hasUncommitted = false
  let hasNewerCommits = false
  try {
    const statusRes = spawn('git', ['-C', engineDir, 'status', '--porcelain', '--', ...paths], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    if (statusRes?.status === 0 && typeof statusRes.stdout === 'string' && statusRes.stdout.trim().length > 0) {
      hasUncommitted = true
    }
    const logRes = spawn('git', ['-C', engineDir, 'log', '-1', '--format=%ct', '--', ...paths], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    if (logRes?.status === 0 && typeof logRes.stdout === 'string') {
      const sec = Number(logRes.stdout.trim())
      if (Number.isFinite(sec) && sec > 0 && sec * 1000 > targetMtimeMs) {
        hasNewerCommits = true
      }
    }
  } catch {
    return null
  }
  return { hasUncommitted, hasNewerCommits }
}

/**
 * Checks whether an implicitly used symlinked `engine/dist-sf` is older than uncommitted edits
 * or commits in `engine/sf/` or `engine/bay/` (the data/assets served from `dist-sf`, since
 * `overlay()` already serves `engine/page/` live from the checkout). Fast and never throws on non-git dirs.
 */
export function detectStaleLinkedDist({
  distArg,
  envDist = process.env.ENGINE_SF_DIST,
  engineDir = ENGINE_DIR,
  spawn = spawnSync,
} = {}) {
  if (distArg || envDist) return null
  const distPath = resolve(engineDir, 'dist-sf')
  try {
    if (!lstatSync(distPath).isSymbolicLink()) return null
  } catch {
    return null
  }
  let distMtimeMs
  try {
    distMtimeMs = statSync(join(distPath, 'sf', 'index.html')).mtimeMs
  } catch {
    return null
  }

  const res = checkGitStaleness({ engineDir, paths: ['sf', 'bay'], targetMtimeMs: distMtimeMs, spawn })
  if (!res || (!res.hasUncommitted && !res.hasNewerCommits)) return null
  const reasons = []
  if (res.hasUncommitted) reasons.push('uncommitted edits in engine/sf/ or engine/bay/')
  if (res.hasNewerCommits) reasons.push(`commits in engine/sf/ or engine/bay/ newer than ${new Date(distMtimeMs).toISOString().slice(0, 10)}`)
  return `Linked engine/dist-sf is stale (${reasons.join(' and ')}). Build your own dist with \`node engine/sf/build.ts --fast --out <dir>\` and pass \`--dist <dir>\`.`
}

/**
 * Checks whether `engine/core/` has uncommitted edits or commits newer than `engine/page/core.wasm`,
 * which `overlay()` always serves from the checkout even when `--dist` or `ENGINE_SF_DIST` is set.
 * Fast and never throws on non-git directories.
 */
export function detectStaleCoreWasm({
  engineDir = ENGINE_DIR,
  spawn = spawnSync,
} = {}) {
  const wasmPath = resolve(engineDir, 'page', 'core.wasm')
  let wasmMtimeMs
  try {
    wasmMtimeMs = statSync(wasmPath).mtimeMs
  } catch {
    return null
  }

  const res = checkGitStaleness({ engineDir, paths: ['core'], targetMtimeMs: wasmMtimeMs, spawn })
  if (!res || (!res.hasUncommitted && !res.hasNewerCommits)) return null
  const reasons = []
  if (res.hasUncommitted) reasons.push('uncommitted edits in engine/core/')
  if (res.hasNewerCommits) reasons.push(`commits in engine/core/ newer than ${new Date(wasmMtimeMs).toISOString().slice(0, 10)}`)
  return `engine/page/core.wasm is stale (${reasons.join(' and ')}). Rebuild with \`npm --prefix engine run core -- --release\`.`
}

function tuple(value, n) {
  const list = Array.isArray(value) ? value : value.split(/[,x]/).map(token => token.trim() ? Number(token) : NaN)
  if (list.length !== n || !list.every(Number.isFinite)) throw Error('Expected ' + n + ' coordinates')
  return list
}

export async function withFrame({ pass, view = 'clay-calm', at, look, size, scale = 1, dist }, run) {
  const preset = VIEWS[view]
  if (!preset) throw Error('Unknown view ' + view)
  const [width, height] = tuple(size ?? preset.size, 2)
  const [x, y, z] = at ? tuple(at, 3) : preset.at
  const [yaw, pitch] = look ? tuple(look, 2) : preset.look
  if (![width, height].every(v => Number.isInteger(v) && v > 0) || !(scale > 0 && scale <= 1)) throw Error('Expected positive size and scale in (0,1]')
  const staleDistWarning = detectStaleLinkedDist({ distArg: dist })
  if (staleDistWarning) console.error('warn: ' + staleDistWarning)
  const staleCoreWarning = detectStaleCoreWasm()
  if (staleCoreWarning) console.error('warn: ' + staleCoreWarning)
  const [{ here, launchChrome, quiet, turn }, { overlay }, { encodePNG, initScript }] = await Promise.all([
    import('../test/kit.mjs'),
    import('../test/sf-overlay.mjs'),
    import('./frame-lab-lib.mjs'),
  ])
  const resolvedDist = dist ?? process.env.ENGINE_SF_DIST ?? resolve(here, 'dist-sf')
  const query = new URLSearchParams({ at: [x, y ?? 120, z], look: [yaw, pitch], walk: 0, first: 0, arrival: 0,
    intro: 0, cars: 0, people: 0, hour: 13, rain: 0, scale, sound: 0 })
  const back = await turn()
  let site, browser, unlock
  try {
    site = await overlay(resolve(resolvedDist), here)
    browser = await launchChrome()
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    page.on('console', msg => { if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) errors.push(msg.text().slice(0, 400)) })
    await page.addInitScript({ content: initScript })
    await page.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
    await page.goto(site.url + '/sf/index.html?' + query, { waitUntil: 'domcontentloaded', timeout: 120000 })
    try {
      await page.waitForFunction(() => document.documentElement.dataset.failed === '1' || globalThis.engine?.seen?.whole > 0, null, { timeout: 120000 })
      await page.evaluate(({ x, y, z, yaw, pitch, above, scale }) => {
        const e = globalThis.engine
        if (document.documentElement.dataset.failed === '1' || !e || !window.frameLab) throw Error('SF or WebGPU failed to start')
        e.realmControls?.fold?.(true)
        e.me.walk(false)
        Object.assign(e.pose, { x, z, y: y ?? e.ground(x, z) + above, yaw: yaw * Math.PI / 180, pitch: pitch * Math.PI / 180 })
        e.scale = scale
        e.hour = 13
        e.rain = 0
      }, { x, y, z, yaw, pitch, above: preset.above, scale: Number(scale) })
      await page.waitForFunction(() => window.frameLab.ready(), null, { timeout: 120000 })
      const frame = await page.evaluate(async label => {
        const e = globalThis.engine, info = e.gpu.device.adapterInfo
        if (!window.frameLab.ready()) throw Error('Frame became unstable before capture')
        const passes = await window.frameLab.capture(label)
        const { upgradesPending, playCompilesPending } = e.pipelines
        if (upgradesPending || playCompilesPending) throw Error('Pipeline compilation resumed during capture')
        return { upgradesPending, playCompilesPending, tiled: e.march.shadeDrawn.tiled, pose: { ...e.pose }, scale: e.scale, adapter: [info.vendor, info.architecture, info.description].join(' ').trim(), passes }
      }, pass)
      if (pass) {
        // heavy lends a turn with a five-second startup wait. Give other SF
        // checks time to finish after capture, before taking the timestamps.
        unlock = await quiet(process.env.VW_HEAVY_JOB ? { within: 120000 } : {})
        if (!unlock) throw Error('GPU still shared after two minutes, no timings collected')
      }
      const measure = async (variant, iters = 32, diffPNG) => {
        const { ms, timings, diffs, image, warmup } = await page.evaluate(args => window.frameLab.bench(args), { variant, order: abba(iters), preview: !!diffPNG })
        if (image) await writeFile(diffPNG, encodePNG(image.width, image.height, Buffer.from(image.data, 'base64')))
        const targets = diffs.filter(d => !d.scratch)
        if (!targets.length) throw Error('No comparable output')
        const sum = key => targets.reduce((n, d) => n + d[key], 0)
        const passTimings = timings.map(({ label, samples }) => ({ label, ...pairedStats(samples) }))
        return { name: variant.name, ...pairedStats(ms), passTimings, warmup,
          allOutputsBitExact: diffs.every(d => d.bitExact), bitExact: targets.every(d => d.bitExact), differingPixels: sum('differingPixels'),
          totalPixels: sum('totalPixels'), outputs: diffs }
      }
      return await run({ ...frame, view, width, height, staleDistWarning, staleCoreWarning }, measure)
    } catch (err) {
      throw Error([err.message, ...errors.slice(-4)].join('\n'), { cause: err })
    }
  } finally {
    unlock?.()
    try { await browser?.close() } finally { site?.stop(); back() }
  }
}

const usage = `node engine/perf/frame-lab.mjs list | bench | ablate | inspect <report.json> [options]
  --view clay-calm|clay-wide|tower   --at x,y,z (metres) --look yaw,pitch (degrees)
  --size WxH (defaults: clay-wide 3384x1289, clay-calm/tower 1920x1080) --scale 1 --dist engine/dist-sf --json
  --pass march-vis|march-shade|LABEL|PREFIX* --iters 32 (even ABBA pair count) --passes
bench
  --wgsl source.wgsl | --replace 'old=new' (repeatable) | --patch edits.json
  --const KEY=NUMBER (repeatable) --diff-png triptych.png [--passes]
ablate
  --preset vis-lobes|shade-flags | --matrix variants.json [--passes]
  USE_GTAO=0 selects the legacy openness() raymarch for ambient occlusion.
inspect <report.json>
  Offline inspection of a saved frame-lab JSON report (ablate, bench, or raw-frame-*.json; no browser/GPU).
  --passes appends per-variant per-subpass timing tables; --json emits normalized JSON with markdown.
A patch is {"replace":[["old","new"]],"constants":{"KEY":0}}. A matrix is an
array of named patches, e.g. [{"name":"base"},{"name":"off","constants":{"MIRRORS":0}}].
Both also accept .mjs default exports. WGSL replacements are literal and global.
The PNG shows base, candidate and amplified changes in red (full visibility or first texture).
bitExact excludes unordered visibility queues. allOutputsBitExact includes them.
Positive saved ms means faster. Saved % is paired median savings / median base ms.
A warning flags unstable warmup or >10% baseline spread across variants. JSON includes raw ABBA samples and per-target diffs.`

function assignment(arg) {
  const index = arg.indexOf('=')
  if (index < 1) throw Error('Expected KEY=VALUE')
  return [arg.slice(0, index), arg.slice(index + 1)]
}
async function load(file) {
  return /\.(mjs|ts)$/.test(file) ? (await import(pathToFileURL(resolve(file)))).default : JSON.parse(await readFile(file, 'utf8'))
}
function escapeCell(value) {
  return String(value ?? '').replace(/\r\n?|\n/g, ' ').replaceAll('|', '\\|')
}
function sanitizeHeading(value) {
  return String(value ?? '').replace(/\r\n?|\n/g, ' ')
}
function fmtFixed(n, digits) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : 'n/a'
}
export function formatPassTimings(rows) {
  const sections = []
  for (const r of rows) {
    if (!Array.isArray(r?.passTimings) || !r.passTimings.length) continue
    sections.push([
      '### Subpass timings: ' + sanitizeHeading(r.name ?? '(unnamed)'),
      '',
      '| Subpass | Base ms | Candidate ms | Median saved ms | Min saved | Max saved |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...r.passTimings.map(p => '| ' + [
        escapeCell(p?.label || '(unlabelled)'),
        ...[p?.baseMs, p?.candMs, p?.medianSavedMs, p?.minSavedMs, p?.maxSavedMs].map(n => fmtFixed(n, 4)),
      ].join(' | ') + ' |'),
    ].join('\n'))
  }
  return sections.join('\n\n')
}
export function markdown(rows, { passes = false } = {}) {
  const warning = clockDriftWarning(rows)
  const summary = [...(warning ? ['**Warning** ' + warning, ''] : []),
    '| Variant | Base ms | Candidate ms | Median saved ms | Min saved | Max saved | Saved % | Differing / total |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map(r => '| ' + [r.name.replaceAll('|', '\\|'), ...[r.baseMs, r.candMs, r.medianSavedMs, r.minSavedMs, r.maxSavedMs].map(n => n.toFixed(4)),
      r.savedPct?.toFixed(2) ?? 'n/a', r.differingPixels + ' / ' + r.totalPixels].join(' | ') + ' |')].join('\n')
  if (!passes) return summary
  const subpasses = formatPassTimings(rows)
  return subpasses ? summary + '\n\n' + subpasses : summary
}
const REQUIRED_TIMING_FIELDS = ['baseMs', 'candMs', 'medianSavedMs', 'minSavedMs', 'maxSavedMs']
const REQUIRED_PIXEL_FIELDS = ['differingPixels', 'totalPixels']
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}
function isReportRow(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    REQUIRED_TIMING_FIELDS.every(k => isFiniteNumber(value[k])) &&
    REQUIRED_PIXEL_FIELDS.every(k => isFiniteNumber(value[k]) && value[k] >= 0),
  )
}
export async function inspectReport(filePath, { passes = false, json = false } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw Error('inspect expects a report JSON file path')
  }
  const abs = resolve(filePath)
  let st
  try {
    st = statSync(abs)
  } catch {
    throw Error(`Report file not found: ${abs}`)
  }
  if (st.isDirectory()) {
    throw Error(`Expected a frame-lab report JSON file, got a directory: ${abs}. Pass a saved raw-frame-*.json or bench/ablate --json file inside it.`)
  }
  let text
  try {
    text = await readFile(abs, 'utf8')
  } catch (err) {
    throw Error(`Cannot read report file ${abs}: ${err.message}`, { cause: err })
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (err) {
    throw Error(`Report file ${abs} is not valid JSON: ${err.message}`, { cause: err })
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Error(`Report file ${abs} is not a frame-lab report (expected a JSON object with "rows" or a bench row).`)
  }
  let rows, kind
  if (Array.isArray(data.rows)) {
    if (!data.rows.length) throw Error(`Report file ${abs} has an empty "rows" array.`)
    if (!data.rows.every(isReportRow)) {
      throw Error(`Report file ${abs} contains invalid row entries (expected objects with "name", finite timing fields, and non-negative "differingPixels"/"totalPixels").`)
    }
    rows = data.rows
    kind = 'ablate'
  } else if (isReportRow(data)) {
    rows = [data]
    kind = 'bench'
  } else {
    throw Error(`Report file ${abs} is not a frame-lab report (expected a JSON object with a non-empty "rows" array or a bench row with "name", finite timing fields, and non-negative "differingPixels"/"totalPixels").`)
  }
  const table = markdown(rows, { passes })
  if (json) {
    return JSON.stringify({
      file: abs,
      kind,
      frame: data.frame ?? null,
      clockDriftWarning: data.clockDriftWarning ?? clockDriftWarning(rows),
      staleDistWarning: data.staleDistWarning ?? null,
      staleCoreWarning: data.staleCoreWarning ?? null,
      rows,
      markdown: table,
    }, null, 2)
  }
  return table
}
const INSPECT_DISALLOWED_OPTS = ['view', 'at', 'look', 'size', 'scale', 'dist', 'pass', 'iters', 'preset', 'matrix', 'patch', 'wgsl', 'diff-png']
export async function main(args) {
  const string = { type: 'string' }, repeated = { ...string, multiple: true, default: [] }
  const { values: opts, positionals } = parseArgs({ args, allowPositionals: true, options: {
    view: string, at: string, look: string, size: string, scale: string, dist: string, pass: string, iters: string,
    matrix: string, preset: string, patch: string, wgsl: string, replace: repeated, const: repeated, 'diff-png': string,
    passes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
  } })
  if (opts.help) return usage
  const [command] = positionals
  if (command === 'inspect') {
    if (positionals.length !== 2) {
      throw Error('inspect expects a single report JSON file path: node engine/perf/frame-lab.mjs inspect <report.json> [--passes] [--json]')
    }
    if (INSPECT_DISALLOWED_OPTS.some(k => opts[k] !== undefined) || opts.replace.length || opts.const.length) {
      throw Error('inspect is offline and only accepts <report.json> with --passes and/or --json')
    }
    return inspectReport(positionals[1], { passes: Boolean(opts.passes), json: Boolean(opts.json) })
  }
  if (positionals.length !== 1 || !['list', 'bench', 'ablate'].includes(command)) throw Error(usage)
  if (command !== 'list' && !opts.pass) throw Error('Provide --pass (try list)')
  if (command === 'list' && (opts.pass || opts.iters || opts.passes)) throw Error('list takes view options only')
  if (command !== 'bench' && (opts.patch || opts.wgsl || opts.replace.length || opts.const.length || opts['diff-png'])) throw Error('Shader edits and --diff-png require bench')
  if (command !== 'ablate' && (opts.preset || opts.matrix)) throw Error('Presets and matrices require ablate')
  const iters = Number(opts.iters ?? 32)
  abba(iters)
  let variants
  if (command === 'bench') {
    const patch = opts.patch ? await load(opts.patch) : {}
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('Expected a patch object')
    const variant = { ...patch }
    if (opts.wgsl) variant.wgsl = await readFile(opts.wgsl, 'utf8')
    if (opts.replace.length) variant.replace = [...(variant.replace ?? []), ...opts.replace.map(assignment)]
    if (opts.const.length) variant.constants = { ...variant.constants, ...Object.fromEntries(opts.const.map(arg => {
      const [k, v] = assignment(arg)
      return [k, v.trim() ? Number(v) : NaN]
    })) }
    variants = validateMatrix([{ name: Object.keys(variant).length ? 'candidate' : 'unchanged', ...variant }])
  }
  if (command === 'ablate') {
    if (!!opts.preset === !!opts.matrix) throw Error('Choose --preset or --matrix')
    if (opts.matrix) variants = validateMatrix(await load(opts.matrix))
  }
  return withFrame(opts, async (frame, measure) => {
    const present = data => JSON.stringify(data, null, 2)
    if (command === 'list') return opts.json ? present(frame) : frame.passes.map(p =>
      [p.label || '(unlabelled)', p.pipelines.flatMap(v => v.shaders).join(', '), p.dispatches + ' dispatches', p.draws + ' draws', p.outputs.map(t => t.format).join(', ')].join(' | ')).join('\n')
    const rows = await runMatrix(variants ?? matrixFor(opts.preset, frame.passes),
      variant => measure(variant, iters, opts['diff-png']))
    const table = markdown(rows, { passes: Boolean(opts.passes) })
    if (opts.json) return present({ frame, clockDriftWarning: clockDriftWarning(rows), staleDistWarning: frame.staleDistWarning ?? null, staleCoreWarning: frame.staleCoreWarning ?? null,
      ...(command === 'bench' ? rows[0] : { rows, markdown: table }) })
    return command === 'bench' ? table + '\n' + present(rows[0].outputs) : table
  })
}

if (import.meta.main) {
  // The shared kit sends lock-wait notices to console.log. Keep stdout machine readable.
  if (process.argv.includes('--json')) console.log = console.error
  try { process.stdout.write(await main(process.argv.slice(2)) + '\n') }
  catch (err) { console.error(err.message); process.exitCode = 1 }
}
