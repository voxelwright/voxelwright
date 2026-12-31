// Run from a linked worktree with the usual engine core build and SF release.
import { spawnSync } from 'node:child_process'
import { lstatSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { abba, clockDriftWarning, matrixFor, pairedStats, runMatrix, validateMatrix } from './frame-lab-lib.mjs'
import {
  computeOverdrawGrid,
  computeRgbDiffGrid,
  decodeTexelColor,
  decodeVisPixel,
  encodeRgbaPng,
  findWorstDiffPixel,
  formatHeatmapSummary,
  formatPixelReport,
  HEATMAP_KINDS,
  isHeatmapKind,
  parsePixelCoord,
  renderHeatmapRgba,
  summarizePassDiffs,
  summarizeWorklistStats,
  unpackTriptychRgba,
  upscaleTileGrid,
} from './frame-debug.ts'
import {
  buildCandidateFromExtracted,
  createOverlayCoreWasmHandler,
  extractWorktreeCandidate,
  flattenCapturedPasses,
  normalizeLiveMarchRuntime,
  validateBuiltSfDist,
} from './cand-extract.ts'
import { classifyShadeTiles16 } from '../page/march-shade/tile-lists.ts'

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

/** Browser-side helper: snapshots world/feature config from `globalThis.engine` for `--cand-overlay` worktree extraction. */
export function readLiveMarchRuntimeInPage(e = globalThis.engine) {
  const w = e?.world
  const g = e?.gpu
  const m = e?.march
  return {
    world: w ? {
      stride: w.stride,
      levels: Array.isArray(w.levels) ? w.levels.map(lv => ({ grid: lv?.grid })) : [],
      options: w.options ? {
        grid: w.options.grid,
        fine: w.options.fine,
        bricks: w.options.bricks,
        surveyedWalls: w.options.surveyedWalls,
        fineSun: w.options.fineSun,
        roadMaterial: w.options.roadMaterial,
      } : {},
    } : null,
    canF16: typeof g?.canF16 === 'boolean' ? g.canF16 : Boolean(g?.device?.features?.has?.('shader-f16')),
    canGroundTrails: typeof m?.canGroundTrails === 'boolean' ? m.canGroundTrails : true,
    behind: Boolean(m?.behind),
    sceneFormat: typeof g?.sceneFormat === 'string' ? g.sceneFormat : (typeof g?.format === 'string' ? g.format : 'rgba16float'),
  }
}

export function wrapFrameError(err, errors = []) {
  const baseMessage = err instanceof Error ? err.message : String(err)
  const wrapped = Error([baseMessage, ...errors.slice(-4)].join('\n'), { cause: err })
  if (err && typeof err === 'object' && Number.isInteger(err.exitCode)) {
    wrapped.exitCode = err.exitCode
  }
  return wrapped
}

export async function withFrame({ pass, view = 'clay-calm', at, look, size, scale = 1, dist, pureDist = false, beforeFreeze, prepareCandidate }, run) {
  const preset = VIEWS[view]
  if (!preset) throw Error('Unknown view ' + view)
  const [width, height] = tuple(size ?? preset.size, 2)
  const [x, y, z] = at ? tuple(at, 3) : preset.at
  const [yaw, pitch] = look ? tuple(look, 2) : preset.look
  if (![width, height].every(v => Number.isInteger(v) && v > 0) || !(scale > 0 && scale <= 1)) throw Error('Expected positive size and scale in (0,1]')
  const staleDistWarning = pureDist ? null : detectStaleLinkedDist({ distArg: dist })
  if (staleDistWarning) console.error('warn: ' + staleDistWarning)
  const staleCoreWarning = pureDist ? null : detectStaleCoreWasm()
  if (staleCoreWarning) console.error('warn: ' + staleCoreWarning)
  const [{ here, launchChrome, quiet, turn }, { overlay }, { plain }, { encodePNG, initScript }] = await Promise.all([
    import('../test/kit.mjs'),
    import('../test/sf-overlay.mjs'),
    import('../player/serve.ts'),
    import('./frame-lab-lib.mjs'),
  ])
  const resolvedDist = dist ?? process.env.ENGINE_SF_DIST ?? resolve(here, 'dist-sf')
  const query = new URLSearchParams({ at: [x, y ?? 120, z], look: [yaw, pitch], walk: 0, first: 0, arrival: 0,
    intro: 0, cars: 0, people: 0, hour: 13, rain: 0, scale, sound: 0 })
  const back = await turn()
  let site, browser, unlock
  async function openReadyPage(url, extraBeforeFreeze) {
    const p = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
    const errs = []
    p.on('pageerror', err => errs.push(err.message))
    p.on('console', msg => { if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) errs.push(msg.text().slice(0, 400)) })
    await p.addInitScript({ content: initScript })
    await p.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
    await p.goto(url + '/sf/index.html?' + query, { waitUntil: 'domcontentloaded', timeout: 120000 })
    try {
      await p.waitForFunction(() => document.documentElement.dataset.failed === '1' || globalThis.engine?.seen?.whole > 0, null, { timeout: 120000 })
      await p.evaluate(({ x, y, z, yaw, pitch, above, scale }) => {
        const e = globalThis.engine
        if (document.documentElement.dataset.failed === '1' || !e || !window.frameLab) throw Error('SF or WebGPU failed to start')
        e.realmControls?.fold?.(true)
        e.me.walk(false)
        Object.assign(e.pose, { x, z, y: y ?? e.ground(x, z) + above, yaw: yaw * Math.PI / 180, pitch: pitch * Math.PI / 180 })
        e.scale = scale
        e.hour = 13
        e.rain = 0
      }, { x, y, z, yaw, pitch, above: preset.above, scale: Number(scale) })
      await p.waitForFunction(() => window.frameLab.ready(), null, { timeout: 120000 })
      const preCapture = extraBeforeFreeze ? await extraBeforeFreeze(p, { width, height, scale: Number(scale) }) : null
      if (extraBeforeFreeze) {
        // Extra debug draws (e.g. COUNT step readback) may compile a variant and bump totalCompiled.
        await p.waitForFunction(() => window.frameLab.ready(), null, { timeout: 120000 })
      }
      return { page: p, errors: errs, preCapture }
    } catch (err) {
      await p.close().catch(() => {})
      throw wrapFrameError(err, errs)
    }
  }
  try {
    site = pureDist ? await plain(resolve(resolvedDist), '127.0.0.1', 0) : await overlay(resolve(resolvedDist), here)
    browser = await launchChrome()
    const { page, errors, preCapture } = await openReadyPage(site.url, beforeFreeze)
    try {
      const runtime = normalizeLiveMarchRuntime(await page.evaluate(readLiveMarchRuntimeInPage))
      const frame = await page.evaluate(async label => {
        const e = globalThis.engine, info = e.gpu.device.adapterInfo
        if (!window.frameLab.ready()) throw Error('Frame became unstable before capture')
        const passes = await window.frameLab.capture(label)
        const { upgradesPending, playCompilesPending } = e.pipelines
        if (upgradesPending || playCompilesPending) throw Error('Pipeline compilation resumed during capture')
        return { upgradesPending, playCompilesPending, tiled: e.march.shadeDrawn.tiled, pose: { ...e.pose }, scale: e.scale, adapter: [info.vendor, info.architecture, info.description].join(' ').trim(), passes }
      }, pass)
      const captureCandidatePasses = async ({ distDir, useOverlay = false }) => {
        let candSite, candPage
        try {
          if (useOverlay) {
            const extraHandler = createOverlayCoreWasmHandler({ distDir, codeDir: here })
            candSite = await overlay(resolve(distDir), here, {
              allowMissingWasm: Boolean(extraHandler),
              ...(extraHandler ? { extraHandler } : {}),
            })
          } else {
            candSite = await plain(resolve(distDir), '127.0.0.1', 0)
          }
          const opened = await openReadyPage(candSite.url, null)
          candPage = opened.page
          try {
            return await candPage.evaluate(async label => {
              if (!window.frameLab.ready()) throw Error('Candidate frame became unstable before capture')
              return window.frameLab.capture(label)
            }, pass)
          } catch (err) {
            throw wrapFrameError(err, opened.errors)
          }
        } finally {
          try { await candPage?.close() } finally { candSite?.stop() }
        }
      }
      const preparedCandidate = prepareCandidate
        ? await prepareCandidate({ ...frame, view, width, height }, { runtime, resolvedDist: resolve(resolvedDist), captureCandidatePasses })
        : null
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
      const benchPreview = async (variant, iters = 2) => {
        const res = await page.evaluate(args => window.frameLab.bench(args), { variant, order: abba(iters), preview: true })
        if (!res.image) throw Error('Selected pass produced no texture preview')
        return {
          ...res,
          rgb: Buffer.from(res.image.data, 'base64'),
          imageWidth: Math.floor(res.image.width / 3),
          imageHeight: res.image.height,
        }
      }
      return await run({ ...frame, view, width, height, staleDistWarning, staleCoreWarning }, measure, { page, preCapture, benchPreview, preparedCandidate, runtime })
    } catch (err) {
      throw wrapFrameError(err, errors)
    }
  } finally {
    unlock?.()
    try { await browser?.close() } finally { site?.stop(); back() }
  }
}

const usage = `node engine/perf/frame-lab.mjs list | bench | ablate | inspect <report.json> | pixel | stats | heatmap [options]
  --view clay-calm|clay-wide|tower   --at x,y,z (metres) --look yaw,pitch (degrees)
  --size WxH (defaults: clay-wide 3384x1289, clay-calm/tower 1920x1080) --scale 1 --dist engine/dist-sf --json
  --pass march-vis|march-shade|LABEL|PREFIX* --iters 32 (even ABBA pair count) --passes
bench
  --wgsl source.wgsl | --replace 'old=new' (repeatable) | --patch edits.json
  --cand-overlay | --cand-dist <dir> (compare live worktree or second built dist vs pure --dist base on one frozen frame)
  --const KEY=NUMBER (repeatable; layers on top of edits or --cand-overlay/--cand-dist) --diff-png triptych.png [--passes]
ablate
  --preset vis-lobes|shade-flags | --matrix variants.json [--passes]
  USE_GTAO=0 selects the legacy openness() raymarch for ambient occlusion.
inspect <report.json>
  Offline inspection of a saved frame-lab JSON report (ablate, bench, or raw-frame-*.json; no browser/GPU).
  --passes appends per-variant per-subpass timing tables; --json emits normalized JSON with markdown.
pixel
  --at-px X,Y | --worst-diff (--wgsl/--replace/--const/--patch) [--pass march-shade] [--view <view>] [--dist <dir>] [--json] [--out <file>]
  Inspects the G-buffer (vis0/vis1), shade class, 16x16 tile bucket, and optional base-vs-candidate pixel diff.
stats
  [--view <view>] [--dist <dir>] [--json] [--out <file>]
  Reads live indirect worklists (edge/refl) and 16x16 shade-tile bucket census.
heatmap
  --kind bucket|steps|overdraw|diff --out <file.png> [--view <view>] [--dist <dir>] [--max <n>] [--wgsl/--replace/--const/--patch] [--json]
  Renders a false-color RGBA PNG spatial heatmap and prints summary stats + legend.
  Note: --kind overdraw renders an estimated per-pixel shading/refinement complexity score (not hardware fragment overdraw).
A patch is {"replace":[["old","new"]],"constants":{"KEY":0}}. A matrix is an
array of named patches, e.g. [{"name":"base"},{"name":"off","constants":{"MIRRORS":0}}].
Both also accept .mjs default exports. WGSL replacements are literal and global.
The PNG shows base, candidate and amplified changes in red (full visibility or first texture).
bitExact excludes unordered visibility queues. allOutputsBitExact includes them.
Positive saved ms means faster. Saved % is paired median savings / median base ms.
A warning flags unstable warmup or >10% baseline spread across variants. JSON includes raw ABBA samples and per-target diffs.
Small or indirect-args buffer outputs include baseU32/candU32/deltaU32 word readbacks.`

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
function fmtIntGrouped(n) {
  return String(Math.trunc(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
export function formatIndirectArgs(rows) {
  const sections = []
  const multi = rows.length > 1
  for (const r of rows) {
    const entries = (Array.isArray(r?.outputs) ? r.outputs : [])
      .filter(o => Array.isArray(o?.baseU32) && Array.isArray(o?.candU32) && o.baseU32.length > 0 && o.candU32.length > 0)
    if (!entries.length) continue
    const lines = entries.map(o => {
      const len = Math.min(o.baseU32.length, o.candU32.length)
      const baseWords = o.baseU32.slice(0, len)
      const candWords = o.candU32.slice(0, len)
      const totalWords = Number.isInteger(o.totalWords) && o.totalWords > len
        ? o.totalWords
        : (Number.isInteger(o.totalPixels) && o.totalPixels > len ? o.totalPixels : len)
      const isTruncated = Boolean(o.truncated) || totalWords > len
      const extraWords = totalWords > len ? totalWords - len : 0
      const truncTag = isTruncated ? (extraWords > 0 ? `, ... +${extraWords} words` : ', ...') : ''
      const changes = []
      for (let k = 0; k < len; k++) {
        const bv = baseWords[k]
        const cv = candWords[k]
        const d = Array.isArray(o.deltaU32) && Number.isFinite(o.deltaU32[k]) ? o.deltaU32[k] : (cv - bv)
        if (!Number.isFinite(d) || d === 0) continue
        const signed = (d > 0 ? '+' : '-') + fmtIntGrouped(d)
        const pct = Number.isFinite(bv) && bv !== 0
          ? `${d > 0 ? '+' : ''}${((d / bv) * 100).toFixed(1)}%`
          : 'n/a'
        changes.push(`w${k}: ${signed} / ${pct}`)
      }
      const hasDiffCount = Number.isInteger(o.differingPixels) && o.differingPixels >= 0
      let suffix
      if (changes.length) {
        if (hasDiffCount && o.differingPixels > changes.length) {
          const hidden = o.differingPixels - changes.length
          suffix = ` (${changes.join(', ')}; +${hidden} more ${hidden === 1 ? 'word differs' : 'words differ'})`
        } else {
          suffix = ` (${changes.join(', ')})`
        }
      } else if (o.bitExact === false || (hasDiffCount && o.differingPixels > 0)) {
        if (hasDiffCount && o.differingPixels > 0) {
          suffix = ` (first ${len} words unchanged; ${o.differingPixels} ${o.differingPixels === 1 ? 'word differs' : 'words differ'})`
        } else {
          suffix = ` (first ${len} words unchanged; differs past decoded prefix)`
        }
      } else if (isTruncated && o.bitExact !== true) {
        suffix = ` (first ${len} words unchanged; truncated)`
      } else {
        suffix = ' (unchanged)'
      }
      return `- ${sanitizeHeading(o.label || '(unlabelled)')}: [${baseWords.join(', ')}${truncTag}] -> [${candWords.join(', ')}${truncTag}]${suffix}`
    })
    const heading = multi
      ? '### Work-list / indirect args: ' + sanitizeHeading(r.name ?? '(unnamed)')
      : '### Work-list / indirect args'
    sections.push([heading, ...lines].join('\n'))
  }
  return sections.join('\n\n')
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
  const parts = [summary]
  const indirect = formatIndirectArgs(rows)
  if (indirect) parts.push(indirect)
  if (passes) {
    const subpasses = formatPassTimings(rows)
    if (subpasses) parts.push(subpasses)
  }
  return parts.join('\n\n')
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
const INSPECT_DISALLOWED_OPTS = ['view', 'at', 'look', 'size', 'scale', 'dist', 'pass', 'iters', 'preset', 'matrix', 'patch', 'wgsl', 'diff-png', 'at-px', 'worst-diff', 'kind', 'out', 'max', 'cand-overlay', 'cand-dist']
const DEBUG_COMMANDS = new Set(['pixel', 'stats', 'heatmap'])

/** Validates `--cand-overlay` and `--cand-dist <dir>` CLI combinations up front (exit code 2 on error). */
export function validateBenchCandidateOptions(opts, { engineDir = ENGINE_DIR, envDist = process.env.ENGINE_SF_DIST } = {}) {
  const candOverlay = Boolean(opts['cand-overlay'])
  const hasCandDist = opts['cand-dist'] !== undefined
  if (!candOverlay && !hasCandDist) return null
  if (candOverlay && hasCandDist) {
    throw usageError('Choose at most one of --cand-overlay or --cand-dist')
  }
  if (opts.wgsl || opts.replace.length || opts.patch) {
    throw usageError('--cand-overlay and --cand-dist cannot be combined with --wgsl, --replace, or --patch (use --const to layer override constants)')
  }
  const baseRaw = opts.dist ?? envDist ?? resolve(engineDir, 'dist-sf')
  const baseDist = validateBuiltSfDist(baseRaw, opts.dist ? '--dist' : 'base dist')
  if (hasCandDist) {
    const candDist = validateBuiltSfDist(opts['cand-dist'], '--cand-dist')
    return { mode: 'cand-dist', baseDist, candDist }
  }
  return { mode: 'cand-overlay', baseDist, candDist: null }
}

/** Resolves a `--cand-overlay` or `--cand-dist` candidate variant against captured base passes. */
export async function resolveCandidateBenchVariant({
  mode,
  baseDist,
  candDist,
  basePasses,
  runtime,
  constants = {},
  extractWorktree = extractWorktreeCandidate,
  captureCandidatePasses,
}) {
  if (mode === 'cand-dist') {
    if (typeof captureCandidatePasses !== 'function') throw Error('captureCandidatePasses is required for --cand-dist')
    const candPasses = await captureCandidatePasses({ distDir: candDist, useOverlay: false })
    const pipelineStages = flattenCapturedPasses(candPasses)
    if (!pipelineStages.length) throw Error(`No captured pipeline stages found in --cand-dist ${candDist}`)
    return validateMatrix([buildCandidateFromExtracted({ name: 'cand-dist', pipelineStages, constants })])[0]
  }
  const direct = await extractWorktree({ basePasses, runtime })
  let pipelineStages = [...direct.pipelineStages]
  const shaderModules = { ...direct.shaderModules }
  if (direct.uncoveredShaders.length > 0 && typeof captureCandidatePasses === 'function') {
    const candPasses = await captureCandidatePasses({ distDir: baseDist, useOverlay: true })
    pipelineStages = [...pipelineStages, ...flattenCapturedPasses(candPasses)]
  }
  if (!Object.keys(shaderModules).length && !pipelineStages.length) {
    throw Error('No candidate shaders extracted from live worktree overlay for the selected pass')
  }
  return validateMatrix([buildCandidateFromExtracted({ name: 'cand-overlay', shaderModules, pipelineStages, constants })])[0]
}

function usageError(message) {
  const err = Error(message)
  err.exitCode = 2
  return err
}

function validateViewOptions(opts) {
  const view = opts.view ?? 'clay-calm'
  const preset = VIEWS[view]
  if (!preset) throw usageError('Unknown view ' + view + ' (expected ' + Object.keys(VIEWS).join('|') + ')')
  let width, height
  try {
    ;[width, height] = tuple(opts.size ?? preset.size, 2)
  } catch (err) {
    throw usageError('Invalid --size: ' + err.message)
  }
  if (![width, height].every(v => Number.isInteger(v) && v > 0)) {
    throw usageError('Expected positive integer --size WxH')
  }
  if (opts.at !== undefined) {
    try { tuple(opts.at, 3) } catch (err) { throw usageError('Invalid --at: ' + err.message) }
  }
  if (opts.look !== undefined) {
    try { tuple(opts.look, 2) } catch (err) { throw usageError('Invalid --look: ' + err.message) }
  }
  const scale = opts.scale === undefined ? 1 : Number(opts.scale)
  if (!Number.isFinite(scale) || !(scale > 0 && scale <= 1)) {
    throw usageError('Expected --scale in (0, 1]')
  }
  const renderW = Math.max(1, Math.round(width * scale))
  const renderH = Math.max(1, Math.round(height * scale))
  return { view, width, height, scale, renderW, renderH }
}

function hasCandidateEdits(opts) {
  return Boolean(opts.patch || opts.wgsl || opts.replace.length || opts.const.length)
}

async function buildCandidateVariant(opts, asUsageError = false) {
  const fail = msg => { throw (asUsageError ? usageError(msg) : Error(msg)) }
  let patch = {}
  if (opts.patch) {
    try { patch = await load(opts.patch) } catch (err) { fail('Cannot load --patch: ' + err.message) }
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('Expected a patch object')
  const variant = { ...patch }
  if (opts.wgsl) {
    try { variant.wgsl = await readFile(opts.wgsl, 'utf8') } catch (err) { fail('Cannot read --wgsl: ' + err.message) }
  }
  if (opts.replace.length) {
    try { variant.replace = [...(variant.replace ?? []), ...opts.replace.map(assignment)] }
    catch (err) { fail('Invalid --replace: ' + err.message) }
  }
  if (opts.const.length) {
    try {
      variant.constants = { ...variant.constants, ...Object.fromEntries(opts.const.map(arg => {
        const [k, v] = assignment(arg)
        return [k, v.trim() ? Number(v) : NaN]
      })) }
    } catch (err) { fail('Invalid --const: ' + err.message) }
  }
  try {
    return validateMatrix([{ name: Object.keys(variant).length ? 'candidate' : 'unchanged', ...variant }])[0]
  } catch (err) {
    fail(err.message)
  }
}

function validateOutFile(outPath, { required = false } = {}) {
  if (outPath === undefined) {
    if (required) throw usageError('Provide --out <file>')
    return null
  }
  if (typeof outPath !== 'string' || !outPath.trim()) {
    throw usageError('Expected a non-empty file path for --out')
  }
  const abs = resolve(outPath)
  try {
    if (statSync(abs).isDirectory()) throw usageError(`Expected a file path for --out, got a directory: ${abs}`)
  } catch (err) {
    if (err?.exitCode === 2) throw err
  }
  // Ensure no existing ancestor directory component is a regular file.
  let cur = dirname(abs)
  while (true) {
    try {
      const st = statSync(cur)
      if (!st.isDirectory()) throw usageError(`Parent path for --out is not a directory: ${cur}`)
      break
    } catch (err) {
      if (err?.exitCode === 2) throw err
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return abs
}

/** Browser-side helper (exported for fake-march offline unit tests): reads worklist stats & shadeDrawn. */
export async function readLiveWorklistStatsInPage(e = globalThis.engine) {
  const m = e.march
  const shadeDrawn = m.shadeDrawn
    ? {
        key: String(m.shadeDrawn.key ?? ''),
        tiled: Boolean(m.shadeDrawn.tiled),
        wanted: Boolean(m.shadeDrawn.wanted),
        mirrors: Boolean(m.shadeDrawn.mirrors),
        localLights: Boolean(m.shadeDrawn.localLights),
      }
    : null
  const tiles = typeof m.readShadeTileStats === 'function' ? await m.readShadeTileStats() : null
  const edges = typeof m.readEdgeWorklistStats === 'function' ? await m.readEdgeWorklistStats() : null
  const refl = typeof m.readReflWorklistStats === 'function' ? await m.readReflWorklistStats() : null
  return {
    tiles,
    edges,
    refl,
    shadeDrawn,
    visW: m.vis0Texture?.width ?? null,
    visH: m.vis0Texture?.height ?? null,
    sparseVis: Boolean(m.sparseVis),
    splitRefl: Boolean(m.splitRefl),
    reflRan: Boolean(m.reflRan),
    tileListsRan: Boolean(m.tileListsRan),
  }
}

async function readLiveWorklistStats(page) {
  return page.evaluate(readLiveWorklistStatsInPage)
}

/**
 * Browser-side helper (exported for fake-march offline unit tests): reads vis0/vis1/tileBucket at (x, y)
 * and, when readColor is true, captures a single full-resolution [visW, visH] target texel using live flags
 * (never marchShot) AFTER snapshotting shadeDrawn so live mirrors/tiled state is never corrupted.
 */
export async function readLiveVisPixelInPage({ x, y, readColor = false }, e = globalThis.engine) {
  const m = e.march
  const device = e.gpu.device
  const BU = globalThis.GPUBufferUsage ?? { MAP_READ: 0x0001, COPY_DST: 0x0008 }
  const TU = globalThis.GPUTextureUsage ?? { COPY_SRC: 0x0001, RENDER_ATTACHMENT: 0x0010 }
  const MAP_READ = globalThis.GPUMapMode?.READ ?? 0x0001
  const vis0 = m.vis0Texture
  const vis1 = m.vis1Texture
  if (!vis0 || !vis1) throw Error('Live visibility textures (vis0/vis1) are unavailable')
  const visW = vis0.width, visH = vis0.height
  if (x < 0 || y < 0 || x >= visW || y >= visH) {
    throw Error(`Pixel (${x}, ${y}) is out of bounds for live visibility target ${visW}x${visH}`)
  }
  // Snapshot shadeDrawn BEFORE any optional color readback draw.
  const shadeDrawn = m.shadeDrawn
    ? {
        key: String(m.shadeDrawn.key ?? ''),
        tiled: Boolean(m.shadeDrawn.tiled),
        wanted: Boolean(m.shadeDrawn.wanted),
        mirrors: Boolean(m.shadeDrawn.mirrors),
        localLights: Boolean(m.shadeDrawn.localLights),
      }
    : null
  const readBuf = device.createBuffer({ size: 32, usage: BU.COPY_DST | BU.MAP_READ })
  const tileGrid = Array.isArray(m.tileGrid) ? [m.tileGrid[0] ?? 0, m.tileGrid[1] ?? 0] : [0, 0]
  const tileIdx = Math.floor(y / 16) * tileGrid[0] + Math.floor(x / 16)
  const canTile = Boolean(m.tileGridBuf && tileGrid[0] > 0 && tileGrid[1] > 0 && tileIdx >= 0 && (tileIdx + 1) * 4 <= m.tileGridBuf.size)
  const tileBuf = canTile ? device.createBuffer({ size: 4, usage: BU.COPY_DST | BU.MAP_READ }) : null
  let vis0Words, vis1Floats, tileBucket = null
  try {
    const enc = device.createCommandEncoder({ label: 'frame-lab-pixel-read' })
    enc.copyTextureToBuffer({ texture: vis0, origin: [x, y] }, { buffer: readBuf, offset: 0 }, [1, 1])
    enc.copyTextureToBuffer({ texture: vis1, origin: [x, y] }, { buffer: readBuf, offset: 16 }, [1, 1])
    if (tileBuf) enc.copyBufferToBuffer(m.tileGridBuf, tileIdx * 4, tileBuf, 0, 4)
    device.queue.submit([enc.finish()])
    await readBuf.mapAsync(MAP_READ)
    const raw = readBuf.getMappedRange().slice(0)
    readBuf.unmap()
    vis0Words = [...new Uint32Array(raw, 0, 4)]
    vis1Floats = [...new Float32Array(raw, 16, 4)]
    if (tileBuf) {
      await tileBuf.mapAsync(MAP_READ)
      tileBucket = new Uint32Array(tileBuf.getMappedRange().slice(0))[0]
      tileBuf.unmap()
    }
  } finally {
    readBuf.destroy()
    tileBuf?.destroy()
  }

  let rawColorBytes = null
  let colorFormat = null
  if (readColor && typeof m.draw === 'function' && typeof e.view === 'function') {
    const fmt = e.gpu.sceneFormat ?? e.gpu.format ?? 'rgba8unorm'
    const texelBytes = fmt === 'rgba32float' ? 16 : fmt === 'rgba16float' ? 8 : 4
    const colorTex = device.createTexture({
      label: 'frame-lab-pixel-color-target',
      size: [visW, visH],
      format: fmt,
      usage: TU.RENDER_ATTACHMENT | TU.COPY_SRC,
    })
    const depthTex = device.createTexture({
      label: 'frame-lab-pixel-depth-target',
      size: [visW, visH],
      format: 'depth32float',
      usage: TU.RENDER_ATTACHMENT,
    })
    const colorBuf = device.createBuffer({ size: Math.max(16, texelBytes), usage: BU.COPY_DST | BU.MAP_READ })
    const prevResting = e.resting
    try {
      e.resting = true
      const target = {
        color: colorTex.createView(),
        depth: depthTex.createView(),
        size: [visW, visH],
        allocSize: [visW, visH],
        uvScale: [1, 1],
        format: fmt,
      }
      const enc = device.createCommandEncoder({ label: 'frame-lab-pixel-color-read' })
      m.draw(enc, target, e.view(), e.flags ?? 0, 0)
      enc.copyTextureToBuffer({ texture: colorTex, origin: [x, y] }, { buffer: colorBuf, offset: 0 }, [1, 1])
      device.queue.submit([enc.finish()])
      await colorBuf.mapAsync(MAP_READ)
      rawColorBytes = [...new Uint8Array(colorBuf.getMappedRange().slice(0, texelBytes))]
      colorBuf.unmap()
      colorFormat = fmt
    } finally {
      e.resting = prevResting
      colorBuf.destroy()
      colorTex.destroy()
      depthTex.destroy()
    }
  }
  return { vis0Words, vis1Floats, tileBucket, visW, visH, shadeDrawn, rawColorBytes, colorFormat }
}

async function readLiveVisPixel(page, x, y, { readColor = false } = {}) {
  return page.evaluate(readLiveVisPixelInPage, { x, y, readColor })
}

async function readLiveVisFull(page) {
  const raw = await page.evaluate(async () => {
    const e = globalThis.engine
    const m = e.march
    const device = e.gpu.device
    const vis0 = m.vis0Texture
    const vis1 = m.vis1Texture
    if (!vis0 || !vis1) throw Error('Live visibility textures (vis0/vis1) are unavailable')
    const visW = vis0.width, visH = vis0.height
    const row = visW * 16
    const bytesPerRow = Math.ceil(row / 256) * 256
    const buf0 = device.createBuffer({ size: bytesPerRow * visH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const buf1 = device.createBuffer({ size: bytesPerRow * visH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const tileGrid = Array.isArray(m.tileGrid) ? [m.tileGrid[0] ?? 0, m.tileGrid[1] ?? 0] : [0, 0]
    const tileBytes = m.tileGridBuf && tileGrid[0] > 0 && tileGrid[1] > 0 ? Math.min(tileGrid[0] * tileGrid[1] * 4, m.tileGridBuf.size) : 0
    const tileBuf = tileBytes > 0 ? device.createBuffer({ size: tileBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null
    const strip = (bytes) => {
      for (let y = 1; y < visH && row !== bytesPerRow; y++) {
        bytes.copyWithin(y * row, y * bytesPerRow, y * bytesPerRow + row)
      }
      return bytes.subarray(0, visH * row)
    }
    try {
      const enc = device.createCommandEncoder({ label: 'frame-lab-vis-full-read' })
      enc.copyTextureToBuffer({ texture: vis0 }, { buffer: buf0, bytesPerRow }, [visW, visH])
      enc.copyTextureToBuffer({ texture: vis1 }, { buffer: buf1, bytesPerRow }, [visW, visH])
      if (tileBuf) enc.copyBufferToBuffer(m.tileGridBuf, 0, tileBuf, 0, tileBytes)
      device.queue.submit([enc.finish()])
      await Promise.all([buf0.mapAsync(GPUMapMode.READ), buf1.mapAsync(GPUMapMode.READ), ...(tileBuf ? [tileBuf.mapAsync(GPUMapMode.READ)] : [])])
      const b0 = strip(new Uint8Array(buf0.getMappedRange().slice(0)))
      const b1 = strip(new Uint8Array(buf1.getMappedRange().slice(0)))
      buf0.unmap()
      buf1.unmap()
      let tileGridB64 = null
      if (tileBuf) {
        tileGridB64 = new Uint8Array(tileBuf.getMappedRange().slice(0)).toBase64()
        tileBuf.unmap()
      }
      const shadeDrawn = m.shadeDrawn
        ? {
            key: String(m.shadeDrawn.key ?? ''),
            tiled: Boolean(m.shadeDrawn.tiled),
            wanted: Boolean(m.shadeDrawn.wanted),
            mirrors: Boolean(m.shadeDrawn.mirrors),
            localLights: Boolean(m.shadeDrawn.localLights),
          }
        : null
      return { visW, visH, tilesX: tileGrid[0], tilesY: tileGrid[1], vis0B64: b0.toBase64(), vis1B64: b1.toBase64(), tileGridB64, shadeDrawn }
    } finally {
      buf0.destroy()
      buf1.destroy()
      tileBuf?.destroy()
    }
  })
  const b0 = Buffer.from(raw.vis0B64, 'base64')
  const b1 = Buffer.from(raw.vis1B64, 'base64')
  const vis0 = new Uint32Array(b0.buffer, b0.byteOffset, b0.byteLength / 4)
  const vis1 = new Float32Array(b1.buffer, b1.byteOffset, b1.byteLength / 4)
  let tileGrid = null
  if (raw.tileGridB64) {
    const bt = Buffer.from(raw.tileGridB64, 'base64')
    tileGrid = new Uint32Array(bt.buffer, bt.byteOffset, bt.byteLength / 4)
  }
  return { visW: raw.visW, visH: raw.visH, tilesX: raw.tilesX, tilesY: raw.tilesY, vis0, vis1, tileGrid, shadeDrawn: raw.shadeDrawn }
}

async function readLiveBucketGrid(page) {
  const fast = await page.evaluate(async () => {
    const e = globalThis.engine
    const m = e.march
    const device = e.gpu.device
    const visW = m.vis0Texture?.width ?? 0
    const visH = m.vis0Texture?.height ?? 0
    const tilesX = m.tileGrid?.[0] ?? 0
    const tilesY = m.tileGrid?.[1] ?? 0
    if (!m.tileGridBuf || !(tilesX > 0 && tilesY > 0)) return null
    const bytes = tilesX * tilesY * 4
    if (m.tileGridBuf.size < bytes) return null
    const readBuf = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    try {
      const enc = device.createCommandEncoder({ label: 'frame-lab-tile-grid-read' })
      enc.copyBufferToBuffer(m.tileGridBuf, 0, readBuf, 0, bytes)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(readBuf.getMappedRange().slice(0)).toBase64()
      readBuf.unmap()
      return { tilesX, tilesY, visW, visH, data }
    } finally {
      readBuf.destroy()
    }
  })
  if (fast) {
    const buf = Buffer.from(fast.data, 'base64')
    return {
      tilesX: fast.tilesX,
      tilesY: fast.tilesY,
      visW: fast.visW || fast.tilesX * 16,
      visH: fast.visH || fast.tilesY * 16,
      tileGrid: new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4),
      source: 'tileGridBuf',
    }
  }
  const full = await readLiveVisFull(page)
  const vis0W = new Uint32Array(full.visW * full.visH)
  for (let i = 0; i < vis0W.length; i++) vis0W[i] = full.vis0[i * 4 + 3]
  const cls = classifyShadeTiles16(vis0W, full.vis1, full.visW, full.visH, Boolean(full.shadeDrawn?.mirrors ?? true))
  return {
    tilesX: cls.grid[0],
    tilesY: cls.grid[1],
    visW: full.visW,
    visH: full.visH,
    tileGrid: cls.tileGrid,
    source: 'vis0-classified',
  }
}

/**
 * Browser-side helper (exported for fake-march offline unit tests): draws a COUNT step-count pass
 * with Target={ color, depth, size, allocSize, uvScale, format } while e.resting=true, and decodes r + g*256.
 * Fails loudly when m.draw or e.view is unavailable (never substitutes vis1.w depth as step counts).
 */
export async function readLiveStepsGridInPage(e = globalThis.engine) {
  const m = e.march
  const device = e.gpu.device
  const BU = globalThis.GPUBufferUsage ?? { MAP_READ: 0x0001, COPY_DST: 0x0008 }
  const TU = globalThis.GPUTextureUsage ?? { COPY_SRC: 0x0001, RENDER_ATTACHMENT: 0x0010 }
  const MAP_READ = globalThis.GPUMapMode?.READ ?? 0x0001
  const vis1 = m.vis1Texture
  const visW = vis1?.width ?? 0
  const visH = vis1?.height ?? 0
  if (!(visW > 0 && visH > 0)) throw Error('Live visibility texture is unavailable for steps heatmap')
  if (typeof m.draw !== 'function' || typeof e.view !== 'function') {
    throw Error('heatmap --kind steps requires engine.march.draw() and engine.view() for COUNT step readback')
  }
  const targetTex = device.createTexture({
    label: 'frame-lab-steps-target',
    size: [visW, visH],
    format: 'rgba8unorm',
    usage: TU.RENDER_ATTACHMENT | TU.COPY_SRC,
  })
  const depthTex = device.createTexture({
    label: 'frame-lab-steps-depth',
    size: [visW, visH],
    format: 'depth32float',
    usage: TU.RENDER_ATTACHMENT,
  })
  const row = visW * 4
  const bytesPerRow = Math.ceil(row / 256) * 256
  const readBuf = device.createBuffer({ size: bytesPerRow * visH, usage: BU.COPY_DST | BU.MAP_READ })
  const prevCount = m.countAsDrawn
  const prevResting = e.resting
  try {
    e.resting = true
    m.countAsDrawn = true
    const enc = device.createCommandEncoder({ label: 'frame-lab-steps-pass' })
    const target = {
      color: targetTex.createView(),
      depth: depthTex.createView(),
      size: [visW, visH],
      allocSize: [visW, visH],
      uvScale: [1, 1],
      format: 'rgba8unorm',
    }
    const flags = ((e.flags ?? 0) & ~(4 | 16)) | 8
    m.draw(enc, target, e.view(), flags, 0)
    enc.copyTextureToBuffer({ texture: targetTex }, { buffer: readBuf, bytesPerRow }, [visW, visH])
    device.queue.submit([enc.finish()])
    await readBuf.mapAsync(MAP_READ)
    const bytes = new Uint8Array(readBuf.getMappedRange().slice(0))
    readBuf.unmap()
    const steps = new Uint16Array(visW * visH)
    for (let y = 0; y < visH; y++) {
      const rowStart = y * bytesPerRow
      const dstRow = y * visW
      for (let x = 0; x < visW; x++) {
        const o = rowStart + x * 4
        steps[dstRow + x] = bytes[o] + bytes[o + 1] * 256
      }
    }
    return { width: visW, height: visH, source: 'march-count', stepsB64: new Uint8Array(steps.buffer).toBase64() }
  } finally {
    m.countAsDrawn = prevCount
    e.resting = prevResting
    readBuf.destroy()
    targetTex.destroy()
    depthTex.destroy()
  }
}

async function readLiveStepsGrid(page) {
  const raw = await page.evaluate(readLiveStepsGridInPage)
  const buf = Buffer.from(raw.stepsB64, 'base64')
  return { width: raw.width, height: raw.height, source: raw.source, grid: new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2) }
}

async function writeTextOut(outPath, text) {
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, text + '\n', 'utf8')
}

export async function main(args, { emit } = {}) {
  const string = { type: 'string' }, repeated = { ...string, multiple: true, default: [] }
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      view: string, at: string, look: string, size: string, scale: string, dist: string, pass: string, iters: string,
      matrix: string, preset: string, patch: string, wgsl: string, replace: repeated, const: repeated, 'diff-png': string,
      'cand-overlay': { type: 'boolean' }, 'cand-dist': string,
      'at-px': string, 'worst-diff': { type: 'boolean' }, kind: string, out: string, max: string,
      passes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
    } })
  } catch (err) {
    const first = args.find(a => !a.startsWith('-'))
    if (DEBUG_COMMANDS.has(first) || args.includes('--cand-dist') || args.includes('--cand-overlay')) {
      throw usageError(err.message)
    }
    throw err
  }
  const { values: opts, positionals } = parsed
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
  if (command === 'pixel') {
    if (positionals.length !== 1) throw usageError('pixel takes no extra positional arguments')
    if (opts.preset || opts.matrix || opts['diff-png'] || opts.iters !== undefined || opts.passes || opts.kind !== undefined || opts.max !== undefined || opts['cand-overlay'] || opts['cand-dist'] !== undefined) {
      throw usageError('pixel only accepts view options, --at-px X,Y or --worst-diff, optional candidate edits, --pass, --json, and --out')
    }
    const viewInfo = validateViewOptions(opts)
    const outPath = validateOutFile(opts.out)
    const hasAtPx = opts['at-px'] !== undefined
    const worstDiffMode = Boolean(opts['worst-diff'])
    if (hasAtPx === worstDiffMode) {
      throw usageError('pixel requires exactly one of --at-px X,Y or --worst-diff')
    }
    let atPx = null
    if (hasAtPx) {
      try { atPx = parsePixelCoord(opts['at-px'], viewInfo.renderW, viewInfo.renderH) }
      catch (err) { throw usageError(err.message) }
    }
    const withEdits = hasCandidateEdits(opts)
    if (worstDiffMode && !withEdits) {
      throw usageError('--worst-diff requires a candidate edit (--wgsl, --replace, --const, or --patch)')
    }
    if (!withEdits && opts.pass !== undefined) {
      throw usageError('pixel --pass requires a candidate edit (--wgsl, --replace, --const, or --patch)')
    }
    const variant = withEdits ? await buildCandidateVariant(opts, true) : null
    const pass = withEdits ? (opts.pass ?? 'march-shade') : undefined
    return withFrame({
      ...opts,
      pass,
      beforeFreeze: async page => (worstDiffMode ? readLiveVisFull(page) : readLiveVisPixel(page, atPx.x, atPx.y, { readColor: !withEdits })),
    }, async (frame, _measure, debug) => {
      let decoded
      let shadeDrawn = debug.preCapture?.shadeDrawn ?? null
      let color = null
      let worstDiff = null
      let passOutputs = null
      if (withEdits) {
        const preview = await debug.benchPreview(variant, 2)
        const oracle = summarizePassDiffs(preview.diffs)
        const { baseRgba, candRgba, diffMask } = unpackTriptychRgba(preview.rgb, preview.imageWidth, preview.imageHeight)
        passOutputs = preview.diffs
        if (worstDiffMode) {
          worstDiff = findWorstDiffPixel(baseRgba, candRgba, preview.imageWidth, preview.imageHeight, { diffMask, oracle })
          const targetX = worstDiff.worst ? worstDiff.worst.x : Math.floor(preview.imageWidth / 2)
          const targetY = worstDiff.worst ? worstDiff.worst.y : Math.floor(preview.imageHeight / 2)
          const full = debug.preCapture
          const vx = Math.min(full.visW - 1, Math.floor((targetX * full.visW) / preview.imageWidth))
          const vy = Math.min(full.visH - 1, Math.floor((targetY * full.visH) / preview.imageHeight))
          const pOff = (vy * full.visW + vx) * 4
          const vis0 = full.vis0.subarray(pOff, pOff + 4)
          const vis1 = full.vis1.subarray(pOff, pOff + 4)
          const tileBucket = full.tileGrid && full.tilesX > 0
            ? full.tileGrid[Math.floor(vy / 16) * full.tilesX + Math.floor(vx / 16)]
            : null
          decoded = decodeVisPixel(vis0, vis1, {
            x: targetX,
            y: targetY,
            visX: vx,
            visY: vy,
            mirrors: shadeDrawn?.mirrors ?? true,
            tileBucket,
          })
          if (worstDiff.worst) {
            color = {
              base: worstDiff.worst.base,
              cand: worstDiff.worst.cand,
              delta: worstDiff.worst.delta,
              l1: worstDiff.worst.l1,
              linf: worstDiff.worst.linf,
              preview: true,
              ...(worstDiff.worst.maskSeverity !== undefined ? { diffMask: worstDiff.worst.maskSeverity } : {}),
            }
          } else {
            const cOff = (targetY * preview.imageWidth + targetX) * 4
            const base = [baseRgba[cOff], baseRgba[cOff + 1], baseRgba[cOff + 2], baseRgba[cOff + 3]]
            const cand = [candRgba[cOff], candRgba[cOff + 1], candRgba[cOff + 2], candRgba[cOff + 3]]
            const pxDiffMask = diffMask[targetY * preview.imageWidth + targetX] ?? 0
            color = { base, cand, delta: [0, 0, 0, 0], l1: 0, linf: 0, preview: true, diffMask: pxDiffMask }
          }
        } else {
          const pre = debug.preCapture
          decoded = decodeVisPixel(pre.vis0Words, pre.vis1Floats, { x: atPx.x, y: atPx.y, mirrors: shadeDrawn?.mirrors ?? true, tileBucket: pre.tileBucket })
          const cx = Math.min(preview.imageWidth - 1, Math.floor((atPx.x * preview.imageWidth) / pre.visW))
          const cy = Math.min(preview.imageHeight - 1, Math.floor((atPx.y * preview.imageHeight) / pre.visH))
          const cOff = (cy * preview.imageWidth + cx) * 4
          const base = [baseRgba[cOff], baseRgba[cOff + 1], baseRgba[cOff + 2], baseRgba[cOff + 3]]
          const cand = [candRgba[cOff], candRgba[cOff + 1], candRgba[cOff + 2], candRgba[cOff + 3]]
          const delta = [cand[0] - base[0], cand[1] - base[1], cand[2] - base[2], cand[3] - base[3]]
          const linf = Math.max(Math.abs(delta[0]), Math.abs(delta[1]), Math.abs(delta[2]))
          const l1 = Math.abs(delta[0]) + Math.abs(delta[1]) + Math.abs(delta[2])
          const pxDiffMask = diffMask[cy * preview.imageWidth + cx] ?? 0
          color = { base, cand, delta, l1, linf, preview: true, diffMask: pxDiffMask }
          worstDiff = findWorstDiffPixel(baseRgba, candRgba, preview.imageWidth, preview.imageHeight, { diffMask, oracle })
        }
      } else {
        const pre = debug.preCapture
        decoded = decodeVisPixel(pre.vis0Words, pre.vis1Floats, { x: atPx.x, y: atPx.y, mirrors: shadeDrawn?.mirrors ?? true, tileBucket: pre.tileBucket })
        if (pre.rawColorBytes && pre.colorFormat) {
          const texel = decodeTexelColor(pre.rawColorBytes, pre.colorFormat)
          color = { base: texel.rgba, format: texel.format, colorSpace: texel.colorSpace, preview: false, marchRedraw: true }
        }
      }
      const mode = worstDiffMode ? 'worst-diff' : 'at-px'
      const md = formatPixelReport({ view: frame.view, width: frame.width, height: frame.height, mode, decoded, shadeDrawn, color, worstDiff })
      const payload = {
        command: 'pixel',
        mode: worstDiffMode ? 'worst-diff' : 'at-px',
        frame,
        shadeDrawn,
        decoded,
        color,
        worstDiff,
        passOutputs,
        markdown: md,
      }
      const output = opts.json ? JSON.stringify(payload, null, 2) : md
      emit?.(output)
      if (outPath) await writeTextOut(outPath, output)
      return output
    })
  }
  if (command === 'stats') {
    if (positionals.length !== 1) throw usageError('stats takes no extra positional arguments')
    if (opts.pass || opts.iters !== undefined || opts.passes || opts.preset || opts.matrix || hasCandidateEdits(opts)
      || opts['diff-png'] || opts['at-px'] !== undefined || opts['worst-diff'] || opts.kind !== undefined || opts.max !== undefined
      || opts['cand-overlay'] || opts['cand-dist'] !== undefined) {
      throw usageError('stats only accepts view options (--view, --at, --look, --size, --scale, --dist), --json, and --out')
    }
    validateViewOptions(opts)
    const outPath = validateOutFile(opts.out)
    return withFrame({
      ...opts,
      pass: undefined,
      beforeFreeze: page => readLiveWorklistStats(page),
    }, async (frame, _measure, debug) => {
      const live = debug.preCapture
      const summary = summarizeWorklistStats({
        tiles: live.tiles,
        edges: live.edges,
        refl: live.refl,
        shadeDrawn: live.shadeDrawn,
        tileListsRan: live.tileListsRan,
        reflRan: live.reflRan,
        sparseVis: live.sparseVis,
        width: live.visW ?? frame.width,
        height: live.visH ?? frame.height,
      })
      const payload = {
        command: 'stats',
        frame,
        flags: { sparseVis: live.sparseVis, splitRefl: live.splitRefl, reflRan: live.reflRan, tileListsRan: live.tileListsRan },
        ...summary,
      }
      const output = opts.json ? JSON.stringify(payload, null, 2) : summary.markdown
      emit?.(output)
      if (outPath) await writeTextOut(outPath, output)
      return output
    })
  }
  if (command === 'heatmap') {
    if (positionals.length !== 1) throw usageError('heatmap takes no extra positional arguments')
    if (opts.iters !== undefined || opts.passes || opts.preset || opts.matrix || opts['diff-png'] || opts['at-px'] !== undefined || opts['worst-diff']
      || opts['cand-overlay'] || opts['cand-dist'] !== undefined) {
      throw usageError('heatmap only accepts --kind, --out, view options, optional --max, and (for --kind diff) candidate edits + --pass')
    }
    if (!opts.kind || !isHeatmapKind(opts.kind)) {
      throw usageError(`Provide --kind ${HEATMAP_KINDS.join('|')}`)
    }
    const outPath = validateOutFile(opts.out, { required: true })
    validateViewOptions(opts)
    let maxVal
    if (opts.max !== undefined) {
      if (opts.kind === 'bucket') {
        throw usageError('--max is only valid for scalar heatmaps (steps, overdraw, diff), not --kind bucket')
      }
      maxVal = Number(opts.max)
      if (!Number.isFinite(maxVal) || maxVal <= 0) throw usageError('Expected --max to be a positive finite number')
    }
    const withEdits = hasCandidateEdits(opts)
    if (opts.kind === 'diff' && !withEdits) {
      throw usageError('heatmap --kind diff requires a candidate edit (--wgsl, --replace, --const, or --patch)')
    }
    if (opts.kind !== 'diff' && (withEdits || opts.pass !== undefined)) {
      throw usageError(`Shader edits and --pass are only valid with heatmap --kind diff (got --kind ${opts.kind})`)
    }
    const variant = opts.kind === 'diff' ? await buildCandidateVariant(opts, true) : null
    const pass = opts.kind === 'diff' ? (opts.pass ?? 'march-shade') : undefined
    return withFrame({
      ...opts,
      pass,
      beforeFreeze: async page => {
        if (opts.kind === 'bucket') return readLiveBucketGrid(page)
        if (opts.kind === 'steps') return readLiveStepsGrid(page)
        if (opts.kind === 'overdraw') return readLiveVisFull(page)
        return null
      },
    }, async (frame, _measure, debug) => {
      let rendered
      let source = ''
      let worstDiff = null
      if (opts.kind === 'bucket') {
        const raw = debug.preCapture
        source = raw.source
        const fullGrid = upscaleTileGrid(raw.tileGrid, raw.tilesX, raw.tilesY, raw.visW, raw.visH)
        rendered = renderHeatmapRgba(fullGrid, raw.visW, raw.visH, { kind: 'bucket' })
      } else if (opts.kind === 'steps') {
        const raw = debug.preCapture
        source = raw.source
        rendered = renderHeatmapRgba(raw.grid, raw.width, raw.height, { kind: 'steps', ...(maxVal !== undefined ? { maxVal } : {}) })
      } else if (opts.kind === 'overdraw') {
        const full = debug.preCapture
        source = full.tileGrid ? 'vis+tileGrid' : 'vis'
        const grid = computeOverdrawGrid(full.vis0, full.vis1, full.tileGrid, full.visW, full.visH, full.tilesX || undefined, full.tilesY || undefined)
        rendered = renderHeatmapRgba(grid, full.visW, full.visH, { kind: 'overdraw', ...(maxVal !== undefined ? { maxVal } : {}) })
      } else {
        const preview = await debug.benchPreview(variant, 2)
        source = pass
        const oracle = summarizePassDiffs(preview.diffs)
        const { baseRgba, candRgba, diffMask } = unpackTriptychRgba(preview.rgb, preview.imageWidth, preview.imageHeight)
        worstDiff = findWorstDiffPixel(baseRgba, candRgba, preview.imageWidth, preview.imageHeight, { diffMask, oracle })
        const diffGrid = computeRgbDiffGrid(baseRgba, candRgba, preview.imageWidth, preview.imageHeight, diffMask)
        rendered = renderHeatmapRgba(diffGrid, preview.imageWidth, preview.imageHeight, { kind: 'diff', ...(maxVal !== undefined ? { maxVal } : {}) })
      }
      const md = formatHeatmapSummary(rendered, outPath, { view: frame.view, source, worstDiff })
      const output = opts.json
        ? JSON.stringify({
            command: 'heatmap',
            kind: rendered.kind,
            out: outPath,
            source,
            width: rendered.width,
            height: rendered.height,
            frame,
            stats: rendered.stats,
            legend: rendered.legend,
            worstDiff,
            markdown: md,
          }, null, 2)
        : md
      emit?.(output)
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, encodeRgbaPng(rendered.rgba, rendered.width, rendered.height))
      return output
    })
  }
  if (positionals.length !== 1 || !['list', 'bench', 'ablate'].includes(command)) throw Error(usage)
  if (opts['at-px'] !== undefined || opts['worst-diff'] || opts.kind !== undefined || opts.out !== undefined || opts.max !== undefined) {
    throw Error('--at-px, --worst-diff, --kind, --out, and --max are only valid for pixel, stats, or heatmap')
  }
  if (command !== 'bench' && (opts['cand-overlay'] || opts['cand-dist'] !== undefined)) {
    throw usageError('--cand-overlay and --cand-dist are only valid for bench')
  }
  if (command !== 'list' && !opts.pass) throw Error('Provide --pass (try list)')
  if (command === 'list' && (opts.pass || opts.iters || opts.passes)) throw Error('list takes view options only')
  if (command !== 'bench' && (opts.patch || opts.wgsl || opts.replace.length || opts.const.length || opts['diff-png'])) throw Error('Shader edits and --diff-png require bench')
  if (command !== 'ablate' && (opts.preset || opts.matrix)) throw Error('Presets and matrices require ablate')
  const iters = Number(opts.iters ?? 32)
  abba(iters)
  let variants
  let candMode = null
  let extraConstants = {}
  if (command === 'bench') {
    candMode = validateBenchCandidateOptions(opts)
    if (candMode) {
      if (opts.const.length) {
        try {
          extraConstants = Object.fromEntries(opts.const.map(arg => {
            const [k, v] = assignment(arg)
            const n = v.trim() ? Number(v) : NaN
            if (!Number.isFinite(n)) throw Error('Expected numeric constants')
            return [k, n]
          }))
        } catch (err) {
          throw usageError('Invalid --const: ' + err.message)
        }
      }
    } else {
      variants = [await buildCandidateVariant(opts)]
    }
  }
  if (command === 'ablate') {
    if (!!opts.preset === !!opts.matrix) throw Error('Choose --preset or --matrix')
    if (opts.matrix) variants = validateMatrix(await load(opts.matrix))
  }
  const frameOpts = candMode
    ? {
        ...opts,
        dist: candMode.baseDist,
        pureDist: true,
        prepareCandidate: (baseFrame, ctx) => resolveCandidateBenchVariant({
          mode: candMode.mode,
          baseDist: candMode.baseDist,
          candDist: candMode.candDist,
          basePasses: baseFrame.passes,
          runtime: ctx.runtime,
          constants: extraConstants,
          captureCandidatePasses: ctx.captureCandidatePasses,
        }),
      }
    : opts
  return withFrame(frameOpts, async (frame, measure, debug) => {
    const present = data => JSON.stringify(data, null, 2)
    if (command === 'list') return opts.json ? present(frame) : frame.passes.map(p =>
      [p.label || '(unlabelled)', p.pipelines.flatMap(v => v.shaders).join(', '), p.dispatches + ' dispatches', p.draws + ' draws', p.outputs.map(t => t.format).join(', ')].join(' | ')).join('\n')
    const activeVariants = candMode ? [debug.preparedCandidate] : (variants ?? matrixFor(opts.preset, frame.passes))
    const rows = await runMatrix(activeVariants,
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
  let emitted = false
  try {
    const out = await main(process.argv.slice(2), {
      emit: text => { emitted = true; process.stdout.write(text + '\n') },
    })
    if (!emitted) process.stdout.write(out + '\n')
  } catch (err) {
    console.error(err.message)
    process.exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : 1
  }
}
