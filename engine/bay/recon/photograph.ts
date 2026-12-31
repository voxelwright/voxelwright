#!/usr/bin/env node
// @ts-nocheck
// Capture pixel-aligned game frames at exact street-photograph pinhole cameras (#1867).
//
//   node engine/bay/recon/photograph.ts --shots shots.json --out ~/.cache/vw-1867/out \
//     [--cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor] [--dist ~/.cache/vw-1867/dist-base] \
//     [--hour 14] [--depth] [--overlay] [--resample] [--timeout 120000]
//
// Or a single shot on the command line:
//   node engine/bay/recon/photograph.ts --name b01 --centre 50973.03,21.62,70832.89 \
//     --heading 1.7456 --pitch 0.18 --w 1200 --h 1200 --f 800 --hour 14 \
//     --cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor --out ~/.cache/vw-1867/out
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { plain } from '../../player/serve.ts'
import { launchChrome, turn } from '../../test/kit.mjs'
import { overlay } from '../../test/sf-overlay.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = resolve(HERE, '../..')
const DEFAULT_DIST = process.env.ENGINE_SF_DIST || join(homedir(), '.cache', 'vw-1867', 'dist-base')
const MAX_NATIVE_W = 3840
const MAX_NATIVE_H = 2160
const MAX_NATIVE_PIXELS = 4_200_000
const FOV_HOLD_ASPECT = 16 / 9
const HFOV_CAP_TAN = Math.tan((95 * Math.PI) / 360)
const MAX_SECTORS_PER_EDIT = 128

/** Exact pinhole basis matching `engine/bay/recon/world.py`'s `View`. */
export function cameraBasis(heading: number, pitch: number) {
  const ch = Math.cos(heading), sh = Math.sin(heading)
  const cp = Math.cos(pitch), sp = Math.sin(pitch)
  const forward = [sh * cp, sp, -ch * cp]
  const right = [ch, 0, sh]
  const up = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ]
  return { forward, right, up }
}

/** Project a world point (metres) to pixel coordinates `[x, y, depth]`, matching `world.View.project`. */
export function projectPoint(shot, pointMetres: number[]) {
  const { forward, right, up } = cameraBasis(shot.heading, shot.pitch)
  const vx = pointMetres[0] - shot.centre[0]
  const vy = pointMetres[1] - shot.centre[1]
  const vz = pointMetres[2] - shot.centre[2]
  const d = vx * forward[0] + vy * forward[1] + vz * forward[2]
  if (!(d > 0)) return [NaN, NaN, d]
  const x = shot.w / 2 + shot.f * (vx * right[0] + vy * right[1] + vz * right[2]) / d
  const y = shot.h / 2 - shot.f * (vx * up[0] + vy * up[1] + vz * up[2]) / d
  return [x, y, d]
}

/**
 * Invert `engine/page/fov.ts`'s `cappedTanHalf` so wide aspects (>16:9) still obtain the exact requested `tanHalf`.
 * Returns the vertical FOV in degrees to assign to `engine.fov`.
 */
export function askFovDeg(wantTanHalf: number, aspect: number) {
  let tAsk = wantTanHalf
  if (aspect > FOV_HOLD_ASPECT && wantTanHalf > HFOV_CAP_TAN / aspect) {
    tAsk = (wantTanHalf * aspect) / FOV_HOLD_ASPECT
  }
  return (2 * Math.atan(tAsk) * 180) / Math.PI
}

/**
 * Plan the render target size and vertical FOV to request from the engine.
 * Uses native 1:1 pinhole rendering whenever the engine supports it directly;
 * otherwise plans a wider pinhole render that strictly covers the asked frustum for resampling.
 */
export function planProjection(shot, { forceResample = false }: { forceResample?: boolean } = {}) {
  const w = Math.round(shot.w), h = Math.round(shot.h), f = Number(shot.f)
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 16 || h < 16) {
    throw new Error(`Shot ${shot.name}: invalid dimensions ${shot.w}x${shot.h}`)
  }
  if (!Number.isFinite(f) || f <= 0) {
    throw new Error(`Shot ${shot.name}: invalid focal length f=${shot.f}`)
  }
  const wantTanHalf = h / (2 * f)
  const wantAspect = w / h
  const nativeFovAsk = askFovDeg(wantTanHalf, wantAspect)
  const fitsNative = !forceResample &&
    w <= MAX_NATIVE_W && h <= MAX_NATIVE_H && w * h <= MAX_NATIVE_PIXELS &&
    nativeFovAsk >= 1 && nativeFovAsk <= 178

  if (fitsNative) {
    return {
      plannedMode: 'native',
      renderW: w,
      renderH: h,
      fovAskDeg: nativeFovAsk,
      wantTanHalf,
      wantFovYDeg: (2 * Math.atan(wantTanHalf) * 180) / Math.PI,
      wantFovXDeg: (2 * Math.atan(w / (2 * f)) * 180) / Math.PI,
    }
  }

  // Wider render for resampling: pick a safe render size and a tanHalf covering both axes with margin.
  const scale = Math.min(1, MAX_NATIVE_W / w, MAX_NATIVE_H / h, Math.sqrt(MAX_NATIVE_PIXELS / (w * h)))
  const margin = 1.06
  const renderW = Math.max(64, Math.min(MAX_NATIVE_W, Math.round(w * scale * margin)))
  const renderH = Math.max(64, Math.min(MAX_NATIVE_H, Math.round(h * scale * margin)))
  const renderAspect = renderW / renderH
  const reqHalfX = w / (2 * f)
  const reqHalfY = h / (2 * f)
  const renderTanHalf = Math.max(reqHalfY, reqHalfX / renderAspect) * margin
  const fovAskDeg = Math.min(176, askFovDeg(renderTanHalf, renderAspect))
  return {
    plannedMode: 'resampled',
    renderW,
    renderH,
    fovAskDeg,
    wantTanHalf,
    wantFovYDeg: (2 * Math.atan(wantTanHalf) * 180) / Math.PI,
    wantFovXDeg: (2 * Math.atan(reqHalfX) * 180) / Math.PI,
  }
}

/** Parse a `path` or `path:key` cells specifier (avoiding Windows-style issues while supporting POSIX paths). */
function splitCellsPath(spec: string) {
  if (typeof spec !== 'string') return { path: null, key: null }
  const expanded = spec.startsWith('~/') ? join(homedir(), spec.slice(2)) : spec
  if (existsSync(expanded)) return { path: resolve(expanded), key: null }
  const colon = expanded.lastIndexOf(':')
  if (colon > 0) {
    const filePart = expanded.slice(0, colon)
    const keyPart = expanded.slice(colon + 1)
    if (existsSync(filePart)) return { path: resolve(filePart), key: keyPart }
  }
  throw new Error(`Cells file not found: ${spec}`)
}

/**
 * Normalize one cells source (file path, `path:key`, `{path, key}`, or inline `{runs|rows, box}`) into
 * `{ label, runs: Int32Array, box: [x0,y0,z0,x1,y1,z1] }`.
 */
export function loadCellsSpec(spec: string, fallbackKey = null) {
  let raw, label, chosenKey = fallbackKey
  if (typeof spec === 'string') {
    const { path, key } = splitCellsPath(spec)
    chosenKey = key ?? fallbackKey
    raw = JSON.parse(readFileSync(path, 'utf8'))
    label = chosenKey ? `${path}:${chosenKey}` : path
  } else if (spec && typeof spec === 'object' && typeof spec.path === 'string') {
    const { path, key } = splitCellsPath(spec.path)
    chosenKey = spec.key ?? key ?? fallbackKey
    raw = JSON.parse(readFileSync(path, 'utf8'))
    label = chosenKey ? `${path}:${chosenKey}` : path
  } else if (spec && typeof spec === 'object') {
    raw = spec
    label = spec.label ?? '<inline>'
    chosenKey = spec.key ?? fallbackKey
  } else {
    throw new Error(`Invalid cells spec: ${JSON.stringify(spec)}`)
  }

  let table = raw
  if (chosenKey !== null && chosenKey !== undefined) {
    if (!table || typeof table !== 'object' || !(chosenKey in table)) {
      const avail = table && typeof table === 'object' ? Object.keys(table).join(', ') : '(none)'
      throw new Error(`Cells key "${chosenKey}" not found in ${label} (available: ${avail})`)
    }
    table = table[chosenKey]
  } else if (table && !Array.isArray(table) && !('runs' in table) && !('rows' in table)) {
    const keys = Object.keys(table)
    throw new Error(
      `Cells file ${label} has named variants [${keys.join(', ')}] instead of top-level "runs"/"rows": pass "${label}:<key>"`,
    )
  }

  let flat: Int32Array<ArrayBuffer>
  if (Array.isArray(table)) {
    if (table.length && Array.isArray(table[0])) {
      flat = new Int32Array(table.length * 5)
      for (let i = 0; i < table.length; i++) {
        const r = table[i]
        if (!Array.isArray(r) || r.length !== 5) throw new Error(`${label}: row ${i} must have 5 integers`)
        for (let k = 0; k < 5; k++) flat[i * 5 + k] = r[k]
      }
    } else {
      flat = Int32Array.from(table)
    }
  } else {
    const src = table.runs ?? table.rows
    if (!Array.isArray(src) && !ArrayBuffer.isView(src)) {
      throw new Error(`${label}: expected "runs" or "rows" array`)
    }
    if (Array.isArray(src) && src.length && Array.isArray(src[0])) {
      flat = new Int32Array(src.length * 5)
      for (let i = 0; i < src.length; i++) {
        const r = src[i]
        if (!Array.isArray(r) || r.length !== 5) throw new Error(`${label}: row ${i} must have 5 integers`)
        for (let k = 0; k < 5; k++) flat[i * 5 + k] = r[k]
      }
    } else {
      flat = Int32Array.from(src)
    }
  }

  if (flat.length % 5 !== 0) {
    throw new Error(`${label}: runs length ${flat.length} is not a multiple of 5`)
  }
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
  let nCells = 0
  for (let i = 0; i < flat.length; i += 5) {
    const rx0 = flat[i], rx1 = flat[i + 1], ry = flat[i + 2], rz = flat[i + 3], kind = flat[i + 4]
    if (rx1 <= rx0) throw new Error(`${label}: run ${i / 5} has x1 (${rx1}) <= x0 (${rx0})`)
    if (kind < 0 || kind > 65535) throw new Error(`${label}: run ${i / 5} has out-of-range kind ${kind}`)
    if (rx0 < x0) x0 = rx0
    if (rx1 > x1) x1 = rx1
    if (ry < y0) y0 = ry
    if (ry + 1 > y1) y1 = ry + 1
    if (rz < z0) z0 = rz
    if (rz + 1 > z1) z1 = rz + 1
    nCells += rx1 - rx0
  }
  const box = flat.length
    ? [x0, y0, z0, x1, y1, z1]
    : (Array.isArray(table?.box) && table.box.length === 6 ? table.box.map(Number) : [0, 0, 0, 0, 0, 0])
  return { label, runs: flat, box, nCells }
}

/**
 * Partition a flat `runs` table into edit chunks sorted by `(y, z, x0)` (required by `Scratch::runs`'s
 * `partition_point` binary search on `y`), where each chunk touches at most `maxSectors` 64x64x64 sectors
 * (well under the engine's 256-sector BMD2 transaction cap).
 */
export function chunkRuns(runs, maxSectors = MAX_SECTORS_PER_EDIT) {
  const nRuns = runs.length / 5
  const indices = Array.from({ length: nRuns }, (_, i) => i)
  indices.sort((a, b) => {
    const oa = a * 5, ob = b * 5
    return (runs[oa + 2] - runs[ob + 2]) || (runs[oa + 3] - runs[ob + 3]) || (runs[oa] - runs[ob])
  })

  const chunks: { runs: Int32Array<ArrayBuffer>; box: number[] }[] = []
  let cur = []
  let sectors = new Set<string>()
  let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity

  const flush = () => {
    if (!cur.length) return
    chunks.push({ runs: Int32Array.from(cur), box: [bx0, by0, bz0, bx1, by1, bz1] })
    cur = []
    sectors = new Set()
    bx0 = by0 = bz0 = Infinity
    bx1 = by1 = bz1 = -Infinity
  }

  for (const idx of indices) {
    const i = idx * 5
    const rx0 = runs[i], rx1 = runs[i + 1], ry = runs[i + 2], rz = runs[i + 3], kind = runs[i + 4]
    const sx0 = Math.floor(rx0 / 64), sx1 = Math.floor((rx1 - 1) / 64)
    const sy = Math.floor(ry / 64), sz = Math.floor(rz / 64)
    const added: string[] = []
    for (let sx = sx0; sx <= sx1; sx++) {
      const key = `${sx},${sy},${sz}`
      if (!sectors.has(key)) added.push(key)
    }
    if (cur.length && sectors.size + added.length > maxSectors) flush()
    for (let sx = sx0; sx <= sx1; sx++) sectors.add(`${sx},${sy},${sz}`)
    cur.push(rx0, rx1, ry, rz, kind)
    if (rx0 < bx0) bx0 = rx0
    if (rx1 > bx1) bx1 = rx1
    if (ry < by0) by0 = ry
    if (ry + 1 > by1) by1 = ry + 1
    if (rz < bz0) bz0 = rz
    if (rz + 1 > bz1) bz1 = rz + 1
  }
  flush()
  return chunks
}

function detectEngineCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ENGINE_DIR, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function normalizeCellsList(cells, cellsKey) {
  if (!cells) return []
  const list = Array.isArray(cells) ? cells : [cells]
  return list.map((c) => loadCellsSpec(c, cellsKey ?? null))
}

function cellsSignature(tables) {
  if (!tables.length) return ''
  return tables.map((t) => `${t.label}:${t.runs.length}:${t.box.join(',')}`).join('|')
}

async function openWorldPage(browser, siteUrl: string, shot, hour, timeout: number) {
  const plan = planProjection(shot, { forceResample: Boolean(shot.forceResample) })
  const context = await browser.newContext({
    viewport: { width: plan.renderW, height: plan.renderH },
    deviceScaleFactor: 1,
  })
  const page = await context.newPage()
  const pageErrors = []
  const httpErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('response', (res) => { if (res.status() >= 500) httpErrors.push(`${res.status()} ${res.url()}`) })

  const yawDeg = (shot.heading * 180) / Math.PI
  const pitchDeg = (shot.pitch * 180) / Math.PI
  const query = new URLSearchParams({
    first: '0',
    arrival: '0',
    boards: '0',
    street: '0',
    people: '0',
    garages: '0',
    sound: '0',
    music: '0',
    rest: '0',
    scale: '1',
    taa: '0',
    taa_sharp: '0',
    roll: '0',
    style: 'c',
    tier: 'desktop',
    quality: 'high',
    at: shot.centre.join(','),
    look: `${yawDeg},${pitchDeg}`,
    fov: String(plan.fovAskDeg),
    hour: String(hour),
  })

  const broke = new Promise((_, reject) => {
    page.once('pageerror', (err) => reject(new Error(`page error during boot: ${err.message}`)))
    page.on('response', (res) => {
      if (res.status() >= 500) reject(new Error(`HTTP ${res.status()} for ${res.url()}`))
    })
  })
  broke.catch(() => {})

  await page.goto(`${siteUrl}/sf/index.html?${query.toString()}`)
  await Promise.race([
    page.waitForFunction(
      () => Boolean(globalThis.engine?.seen?.whole && globalThis.engine?.world && globalThis.engine?.march),
      null,
      { timeout },
    ),
    broke,
  ])

  // Hide all DOM HUD layers (never match `html[data-hud]`!) and enforce clean fly-camera state.
  await page.addStyleTag({
    content: '#hud, #aim, #boom, #tools, #over, #where, #loading, #realm, #first, #lobby-tag { display: none !important; visibility: hidden !important; }',
  })
  await page.evaluate(() => {
    const e = globalThis.engine
    if (e.me?.on) e.me.walk(false)
    e.pickTool?.(-1)
    if (e.street) e.street.enabled = false
    if (e.neighborhood) e.neighborhood.enabled = false
    if (e.march && 'sparseVis' in e.march) e.march.sparseVis = false
    e.taa.enabled = false
    e.taa.sharpness = 0
    e.scale = 1
  })

  return { context, page, pageErrors, httpErrors }
}

async function applyAndVerifyCells(page, tables, timeout: number) {
  if (!tables.length) {
    return { loaded: 0, equal: 0, allEqual: true, chunks: 0, files: [] }
  }
  const allChunks: { runs: Int32Array<ArrayBuffer>; box: number[] }[] = []
  for (const t of tables) {
    for (const c of chunkRuns(t.runs)) allChunks.push(c)
  }

  for (let idx = 0; idx < allChunks.length; idx++) {
    const chunk = allChunks[idx]
    const before = await page.evaluate(({ runs, box }) => {
      const e = globalThis.engine
      const prevSeq = e.world.editCount ?? e.world.editSeq ?? 0
      const prevRefused = e.world.stats?.refused ?? 0
      const prevCrashed = e.world.stats?.crashed ?? 0
      const nRuns = runs.length / 5
      const words = new Int32Array(2 + runs.length)
      words[0] = 1
      words[1] = nRuns
      words.set(runs, 2)
      e.world.edit({ words, box })
      return { prevSeq, prevRefused, prevCrashed }
    }, { runs: Array.from(chunk.runs), box: chunk.box })

    await page.waitForFunction(({ wantSeq, prevRefused, prevCrashed }) => {
      const e = globalThis.engine
      if ((e.world.stats?.refused ?? 0) > prevRefused) {
        throw new Error(`world.edit refused (refused=${e.world.stats.refused})`)
      }
      if ((e.world.stats?.crashed ?? 0) > prevCrashed) {
        throw new Error(`paged world crashed: ${e.world.stats?.lastFailure?.message ?? 'unknown'}`)
      }
      const seq = e.world.editCount ?? e.world.editSeq ?? 0
      const submitted = e.world.submittedEditCount ?? seq
      return seq >= wantSeq && submitted === seq
    }, { wantSeq: before.prevSeq + 1, prevRefused: before.prevRefused, prevCrashed: before.prevCrashed }, { timeout })
  }

  // Wait for every affected sector and sun tile to rebuild cleanly after the edit commits.
  await page.waitForFunction(() => {
    const e = globalThis.engine, s = e.world.stats
    return s.wanted === 0 && s.stale === 0 && s.ready > 0 &&
      !e.settling && e.dropping === 0 &&
      e.march.glassReady !== false &&
      (e.march.sun?.spoiled ?? 0) === 0
  }, null, { timeout })

  // Read back every single loaded cell (last-write-wins if tables overlap) via `engine.kind(x, y, z)`.
  const readback = await page.evaluate((serializedTables) => {
    const e = globalThis.engine
    const expected = new Map()
    for (const runs of serializedTables) {
      for (let i = 0; i < runs.length; i += 5) {
        const x0 = runs[i], x1 = runs[i + 1], y = runs[i + 2], z = runs[i + 3], kind = runs[i + 4]
        for (let x = x0; x < x1; x++) expected.set(`${x},${y},${z}`, [x, y, z, kind])
      }
    }
    let equal = 0, intruders = 0
    const mismatches = [], intruding = []
    for (const [x, y, z, want] of expected.values()) {
      const got = e.kind(x, y, z)
      if (got === want) equal++
      else if (want === 0) { intruders++; if (intruding.length < 10) intruding.push({ x, y, z, got }) }
      else if (mismatches.length < 10) mismatches.push({ x, y, z, want, got })
    }
    return { loaded: expected.size, equal, intruders, intruding, mismatches, editSeq: e.world.editCount ?? e.world.editSeq ?? 0 }
  }, tables.map((t: { runs: Iterable<unknown> | ArrayLike<unknown> }) => Array.from(t.runs)))

  // Something else of the city (a shop's interior, a lamp post) may stand itself up again in air that was cleared.
  // That is the city's doing and is reported. A wrong solid cell is ours, and no picture is taken of it.
  if (readback.intruders) console.warn(`photograph: ${readback.intruders} cleared cells were filled again by the city, first: ${JSON.stringify(readback.intruding.slice(0, 3))}`)
  if (readback.equal + readback.intruders !== readback.loaded) {
    throw new Error(
      `Cell readback mismatch: ${readback.equal}/${readback.loaded} equal; first mismatches: ${JSON.stringify(readback.mismatches)}`,
    )
  }

  return {
    loaded: readback.loaded,
    equal: readback.equal,
    intruders: readback.intruders,
    allEqual: readback.intruders === 0,
    chunks: allChunks.length,
    editSeq: readback.editSeq,
    files: tables.map((t) => ({ label: t.label, cells: t.nCells, box: t.box })),
  }
}

async function captureOneShot(page, shot, { hour, wantDepth, forceResample, timeout }) {
  const t0 = Date.now()
  const plan = planProjection(shot, { forceResample })

  const curSize = await page.evaluate(() => {
    const c = document.querySelector('body > canvas') ?? document.querySelector('canvas')
    return { innerW: innerWidth, innerH: innerHeight, canvasW: c?.width ?? 0, canvasH: c?.height ?? 0 }
  })
  if (curSize.innerW !== plan.renderW || curSize.innerH !== plan.renderH) {
    await page.setViewportSize({ width: plan.renderW, height: plan.renderH })
  }

  const startFrames = await page.evaluate(({ centre, heading, pitch, fovAskDeg, hour }) => {
    const e = globalThis.engine
    if (e.me?.on) e.me.walk(false)
    e.pickTool?.(-1)
    if (e.street) e.street.enabled = false
    if (e.neighborhood) e.neighborhood.enabled = false
    if (e.march && 'sparseVis' in e.march) e.march.sparseVis = false
    Object.assign(e.pose, { x: centre[0], y: centre[1], z: centre[2], yaw: heading, pitch })
    delete e.pose.tilt
    e.fov = fovAskDeg
    e.scale = 1
    e.taa.enabled = false
    e.taa.sharpness = 0
    e.realmControls?.sky?.set?.('clear')
    e.hour = hour
    e.fog = 0
    e.rain = 0
    e.skyLut?.invalidate?.()
    e.envProbe?.invalidate?.()
    return e.frames ?? 0
  }, { centre: shot.centre, heading: shot.heading, pitch: shot.pitch, fovAskDeg: plan.fovAskDeg, hour })

  // Wait for resize settle (canvas backing store matches viewport unless GPU-capped), vis textures ready,
  // world settle, and >= 8 fresh frames (with >= 3 frames after canvas reached its target size).
  try {
    await page.waitForFunction(({ renderW, renderH, minFrames, wantDepth }) => {
      const e = globalThis.engine, s = e.world.stats
      const c = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      if (!c || c.width < 16 || c.height < 16) return false
      const sizeSettled = (c.width === renderW && c.height === renderH) || (innerWidth === renderW && innerHeight === renderH && e.frames >= minFrames + 12)
      if (!sizeSettled) {
        globalThis.__reconSizeReadyAt = null
        return false
      }
      if (globalThis.__reconSizeReadyAt == null) globalThis.__reconSizeReadyAt = e.frames ?? 0
      const postResizeFrames = (e.frames ?? 0) - globalThis.__reconSizeReadyAt
      const visReady = !wantDepth || (
        e.march?.vis0Texture && e.march?.vis1Texture &&
        e.march.vis0Texture.width >= c.width && e.march.vis0Texture.height >= c.height &&
        e.march.vis1Texture.width >= c.width && e.march.vis1Texture.height >= c.height
      )
      return postResizeFrames >= 3 &&
        visReady &&
        s.wanted === 0 && s.stale === 0 && s.ready > 0 &&
        !e.settling && e.dropping === 0 &&
        e.march.glassReady !== false &&
        (e.march.sun?.spoiled ?? 0) === 0 &&
        (e.far?.stats?.coming ?? 0) === 0 &&
        (e.frames ?? 0) >= minFrames
    }, { renderW: plan.renderW, renderH: plan.renderH, minFrames: startFrames + 8, wantDepth }, { timeout })
  } catch (err) {
    const diag = await page.evaluate(({ renderW, renderH, minFrames }) => {
      const e = globalThis.engine, s = e?.world?.stats
      const c = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      return {
        renderW, renderH, minFrames,
        inner: [innerWidth, innerHeight],
        canvas: c ? [c.width, c.height] : null,
        canvasClient: c ? [c.clientWidth, c.clientHeight, getComputedStyle(c).display, getComputedStyle(c).width, getComputedStyle(c).height] : null,
        vis0: e?.march?.vis0Texture ? [e.march.vis0Texture.width, e.march.vis0Texture.height] : null,
        frames: e?.frames,
        wanted: s?.wanted, stale: s?.stale, ready: s?.ready,
        settling: e?.settling, dropping: e?.dropping,
        glassReady: e?.march?.glassReady,
        sunSpoiled: e?.march?.sun?.spoiled, sunUndrawn: e?.march?.sun?.undrawn,
        farComing: e?.far?.stats?.coming,
        resting: e?.resting, idling: e?.idling,
      }
    }, { renderW: plan.renderW, renderH: plan.renderH, minFrames: startFrames + 8 }).catch(() => null)
    throw new Error(`Shot ${shot.name}: timed out waiting for settle (${err.message}); state=${JSON.stringify(diag)}`)
  } finally {
    await page.evaluate(() => { globalThis.__reconSizeReadyAt = null }).catch(() => {})
  }

  // Atomically capture canvas RGBA (+ optional vis0/vis1 depth & first-hit cells) in the microtask right after a draw.
  const raw = await page.evaluate(async ({ wantW, wantH, wantF, wantTanHalf, wantDepth, forceResample }) => {
    const e = globalThis.engine
    const worldCanvas = document.querySelector('body > canvas') ?? document.querySelector('canvas')
    if (!worldCanvas || !worldCanvas.width || !worldCanvas.height) {
      throw new Error('World canvas missing or zero-sized')
    }

    // Wait for a freshly rendered frame and run in its microtask immediately after queue.submit().
    await new Promise((resolveFrame, rejectFrame) => {
      if (typeof e.watch !== 'function') { requestAnimationFrame(resolveFrame); return }
      let off = () => {}
      const timer = setTimeout(() => { off(); rejectFrame(new Error('Timed out waiting for rendered frame')) }, 15_000)
      off = e.watch(() => { off(); clearTimeout(timer); queueMicrotask(resolveFrame) })
    })

    const cw = worldCanvas.width, ch = worldCanvas.height
    const v = e.view()
    // Read WebGPU swapchain directly via `toDataURL('image/png')` (headless Vulkan `ctx2d.drawImage` onto an
    // unattached 2D canvas can return transparent black).
    const rawDataUrl = worldCanvas.toDataURL('image/png')

    // Queue GPU readback of vis0Texture & vis1Texture immediately while this exact frame's vis buffers are resident.
    let visRead: { vw: number; vh: number; bytesPerRow: number; buf0: GPUBuffer; buf1: GPUBuffer } | null = null
    if (wantDepth) {
      const device = e.gpu?.device
      const vis0Tex = e.march?.vis0Texture
      const vis1Tex = e.march?.vis1Texture
      if (!device || !vis0Tex || !vis1Tex) {
        throw new Error('--depth requested but engine.gpu.device or march.vis0Texture/vis1Texture is unavailable')
      }
      const vw = Math.min(cw, vis0Tex.width, vis1Tex.width)
      const vh = Math.min(ch, vis0Tex.height, vis1Tex.height)
      const bytesPerRow = Math.ceil((vw * 16) / 256) * 256
      const bufSize = bytesPerRow * vh
      const buf0 = device.createBuffer({ size: bufSize, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const buf1 = device.createBuffer({ size: bufSize, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder({ label: 'recon-depth-readback' })
      enc.copyTextureToBuffer({ texture: vis0Tex, origin: [0, 0, 0] }, { buffer: buf0, bytesPerRow }, [vw, vh, 1])
      enc.copyTextureToBuffer({ texture: vis1Tex, origin: [0, 0, 0] }, { buffer: buf1, bytesPerRow }, [vw, vh, 1])
      device.queue.submit([enc.finish()])
      visRead = { vw, vh, bytesPerRow, buf0, buf1 }
    }

    const renderedF = ch / (2 * v.tanHalf)
    const isNative = !forceResample &&
      cw === wantW && ch === wantH &&
      Math.abs(v.tanHalf - wantTanHalf) / wantTanHalf < 1e-4 &&
      Math.abs(e.scale - 1) < 1e-5 &&
      !e.taa.enabled

    // Check frustum coverage when resampling.
    const wantHalfX = wantW / (2 * wantF)
    const wantHalfY = wantH / (2 * wantF)
    const rendHalfX = cw / (2 * renderedF)
    const rendHalfY = ch / (2 * renderedF)
    if (!isNative && (rendHalfX + 1e-6 < wantHalfX || rendHalfY + 1e-6 < wantHalfY)) {
      if (visRead) { visRead.buf0.destroy(); visRead.buf1.destroy() }
      return { needWider: true, cw, ch, tanHalf: v.tanHalf, renderedF }
    }

    const toB64 = (bytes: Uint8Array<ArrayBuffer>) => {
      let s = ''
      for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      return btoa(s)
    }

    // Separable Lanczos-3 resampler for exact pinhole alignment when native 1:1 could not be used.
    const lanczos3 = (x: number) => {
      const ax = Math.abs(x)
      if (ax < 1e-8) return 1
      if (ax >= 3) return 0
      const px = Math.PI * ax
      return (Math.sin(px) / px) * (Math.sin(px / 3) / (px / 3))
    }

    // Decode the captured frame to verify it is non-blank (opaque and non-zero) and to supply RGBA for resampling.
    const img = new Image()
    img.src = rawDataUrl
    await img.decode()
    const probe = document.createElement('canvas')
    probe.width = isNative ? 32 : cw
    probe.height = isNative ? 32 : ch
    const probeCtx = probe.getContext('2d')
    if (!probeCtx) throw new Error('Could not create 2D decode context')
    probeCtx.drawImage(img, 0, 0, probe.width, probe.height)
    img.src = ''
    const probeData = probeCtx.getImageData(0, 0, probe.width, probe.height).data
    let nonZero = 0, opaque = 0
    const step = Math.max(4, Math.floor(probeData.length / 4096) * 4)
    for (let i = 0; i < probeData.length; i += step) {
      if (probeData[i + 3] === 255) opaque++
      if (probeData[i] | probeData[i + 1] | probeData[i + 2]) nonZero++
    }
    if (opaque === 0 || nonZero === 0) {
      if (visRead) { visRead.buf0.destroy(); visRead.buf1.destroy() }
      probe.width = 0; probe.height = 0
      throw new Error(`Captured world canvas is blank (opaqueSamples=${opaque}, nonZeroSamples=${nonZero})`)
    }

    let pngBase64
    if (isNative) {
      pngBase64 = rawDataUrl.split(',')[1]
    } else {
      const src = probeData
      const ratio = renderedF / wantF
      const radius = Math.max(1, ratio) * 3
      const invScale = Math.min(1, 1 / ratio)

      // Horizontal pass: cw x ch -> wantW x ch
      const tmp = new Float32Array(wantW * ch * 4)
      for (let ox = 0; ox < wantW; ox++) {
        const sx = cw / 2 + ratio * (ox + 0.5 - wantW / 2) - 0.5
        const i0 = Math.max(0, Math.floor(sx - radius))
        const i1 = Math.min(cw - 1, Math.ceil(sx + radius))
        const weights = new Float32Array(i1 - i0 + 1)
        let wSum = 0
        for (let ix = i0; ix <= i1; ix++) {
          const w = lanczos3((ix - sx) * invScale)
          weights[ix - i0] = w
          wSum += w
        }
        const invSum = wSum ? 1 / wSum : 1
        for (let y = 0; y < ch; y++) {
          let r = 0, g = 0, b = 0, a = 0
          const rowOff = y * cw * 4
          for (let ix = i0; ix <= i1; ix++) {
            const w = weights[ix - i0]
            const p = rowOff + ix * 4
            r += src[p] * w
            g += src[p + 1] * w
            b += src[p + 2] * w
            a += src[p + 3] * w
          }
          const o = (y * wantW + ox) * 4
          tmp[o] = r * invSum
          tmp[o + 1] = g * invSum
          tmp[o + 2] = b * invSum
          tmp[o + 3] = a * invSum
        }
      }

      // Vertical pass: wantW x ch -> wantW x wantH
      const outCanvas = document.createElement('canvas')
      outCanvas.width = wantW
      outCanvas.height = wantH
      const outCtx = outCanvas.getContext('2d')
      const outImg = outCtx.createImageData(wantW, wantH)
      const outData = outImg.data
      for (let oy = 0; oy < wantH; oy++) {
        const sy = ch / 2 + ratio * (oy + 0.5 - wantH / 2) - 0.5
        const j0 = Math.max(0, Math.floor(sy - radius))
        const j1 = Math.min(ch - 1, Math.ceil(sy + radius))
        const weights = new Float32Array(j1 - j0 + 1)
        let wSum = 0
        for (let iy = j0; iy <= j1; iy++) {
          const w = lanczos3((iy - sy) * invScale)
          weights[iy - j0] = w
          wSum += w
        }
        const invSum = wSum ? 1 / wSum : 1
        for (let ox = 0; ox < wantW; ox++) {
          let r = 0, g = 0, b = 0, a = 0
          for (let iy = j0; iy <= j1; iy++) {
            const w = weights[iy - j0]
            const p = (iy * wantW + ox) * 4
            r += tmp[p] * w
            g += tmp[p + 1] * w
            b += tmp[p + 2] * w
            a += tmp[p + 3] * w
          }
          const o = (oy * wantW + ox) * 4
          outData[o] = Math.max(0, Math.min(255, Math.round(r * invSum)))
          outData[o + 1] = Math.max(0, Math.min(255, Math.round(g * invSum)))
          outData[o + 2] = Math.max(0, Math.min(255, Math.round(b * invSum)))
          outData[o + 3] = Math.max(0, Math.min(255, Math.round(a * invSum)))
        }
      }
      outCtx.putImageData(outImg, 0, 0)
      pngBase64 = outCanvas.toDataURL('image/png').split(',')[1]
      outCanvas.width = 0
      outCanvas.height = 0
    }
    probe.width = 0
    probe.height = 0

    let depthOut = null
    if (visRead) {
      const { vw, vh, bytesPerRow, buf0, buf1 } = visRead
      try {
        await Promise.all([buf0.mapAsync(GPUMapMode.READ), buf1.mapAsync(GPUMapMode.READ)])
        const raw0 = new Int32Array(buf0.getMappedRange().slice(0))
        const raw1 = new Float32Array(buf1.getMappedRange().slice(0))
        const strideWords = bytesPerRow / 4
        const depthU16 = new Uint16Array(wantW * wantH)
        const cellsI32 = new Int32Array(wantW * wantH * 4)
        let hitPixels = 0
        const ratio = renderedF / wantF
        for (let oy = 0; oy < wantH; oy++) {
          const sy = isNative
            ? Math.min(vh - 1, oy)
            : Math.max(0, Math.min(vh - 1, Math.round(ch / 2 + ratio * (oy + 0.5 - wantH / 2) - 0.5)))
          const rowOff = sy * strideWords
          for (let ox = 0; ox < wantW; ox++) {
            const sx = isNative
              ? Math.min(vw - 1, ox)
              : Math.max(0, Math.min(vw - 1, Math.round(cw / 2 + ratio * (ox + 0.5 - wantW / 2) - 0.5)))
            const srcIdx = rowOff + sx * 4
            const flags = raw0[srcIdx + 3] >>> 0
            const dstPix = oy * wantW + ox
            if ((flags & (1 << 23)) !== 0) {
              const t = raw1[srcIdx]
              if (Number.isFinite(t) && t > 0) {
                depthU16[dstPix] = Math.min(32767, Math.max(1, Math.round(t)))
              }
              const cOff = dstPix * 4
              cellsI32[cOff] = raw0[srcIdx]
              cellsI32[cOff + 1] = raw0[srcIdx + 1]
              cellsI32[cOff + 2] = raw0[srcIdx + 2]
              cellsI32[cOff + 3] = flags & 0xffff
              hitPixels++
            }
          }
        }
        depthOut = {
          w: wantW,
          h: wantH,
          visDims: [vw, vh],
          hitPixels,
          totalPixels: wantW * wantH,
          depthBase64: toB64(new Uint8Array(depthU16.buffer)),
          cellsBase64: toB64(new Uint8Array(cellsI32.buffer)),
        }
      } finally {
        try { buf0.unmap() } catch { /* already unmapped */ }
        try { buf1.unmap() } catch { /* already unmapped */ }
        buf0.destroy()
        buf1.destroy()
      }
    }

    const release = (await e.tiles?.where?.())?.release ?? null
    return {
      needWider: false,
      mode: isNative ? 'native' : 'resampled',
      resampled: !isNative,
      pngBase64,
      depthOut,
      release,
      rendered: {
        w: cw,
        h: ch,
        f: renderedF,
        tanHalf: v.tanHalf,
        fovYDeg: (2 * Math.atan(v.tanHalf) * 180) / Math.PI,
        fovXDeg: (2 * Math.atan(cw / (2 * renderedF)) * 180) / Math.PI,
        canvas: [cw, ch],
        scale: e.scale,
        taa: Boolean(e.taa?.enabled),
        taaSharpness: e.taa?.sharpness ?? 0,
        sparseVis: Boolean(e.march?.sparseVis),
        jitter: [0, 0],
      },
      camera: {
        eyeCells: [...v.eye],
        forward: [...v.forward],
        right: [...v.right],
        up: [...v.up],
        pose: { x: e.pose.x, y: e.pose.y, z: e.pose.z, yaw: e.pose.yaw, pitch: e.pose.pitch },
      },
      scene: {
        weather: 'clear',
        hour: e.hour,
        rain: e.rain,
        fog: e.fog,
        tool: e.tool,
        hudHidden: true,
        streetEnabled: Boolean(e.street?.enabled),
        peopleCount: e.folk?.count ?? 0,
      },
      world: {
        editSeq: e.world.editCount ?? e.world.editSeq ?? 0,
        ready: e.world.stats.ready,
        wanted: e.world.stats.wanted,
        stale: e.world.stats.stale,
        refused: e.world.stats.refused ?? 0,
        failedTiles: e.tiles?.tally?.failed ?? 0,
        failedFar: e.far?.stats?.failed ?? 0,
      },
    }
  }, {
    wantW: Math.round(shot.w),
    wantH: Math.round(shot.h),
    wantF: Number(shot.f),
    wantTanHalf: plan.wantTanHalf,
    wantDepth,
    forceResample,
  })

  if (raw.needWider) {
    if (forceResample) {
      throw new Error(`Shot ${shot.name}: rendered frustum (${raw.cw}x${raw.ch}, tanHalf=${raw.tanHalf}) still did not cover requested pinhole`)
    }
    return captureOneShot(page, shot, { hour, wantDepth, forceResample: true, timeout })
  }

  // Verify camera pose and orientation matched the request tightly.
  const wantBasis = cameraBasis(shot.heading, shot.pitch)
  const eyeErr = Math.max(
    Math.abs(raw.camera.eyeCells[0] - shot.centre[0] * 10),
    Math.abs(raw.camera.eyeCells[1] - shot.centre[1] * 10),
    Math.abs(raw.camera.eyeCells[2] - shot.centre[2] * 10),
  )
  const fwdErr = Math.max(...wantBasis.forward.map((v, i) => Math.abs(v - raw.camera.forward[i])))
  const rightErr = Math.max(...wantBasis.right.map((v, i) => Math.abs(v - raw.camera.right[i])))
  if (eyeErr > 1e-2 || fwdErr > 1e-5 || rightErr > 1e-5) {
    throw new Error(
      `Shot ${shot.name}: camera mismatch (eyeErr=${eyeErr} cells, fwdErr=${fwdErr}, rightErr=${rightErr})`,
    )
  }
  if (raw.world.failedTiles > 0 || raw.world.failedFar > 0) {
    throw new Error(`Shot ${shot.name}: tile/far load failures (tiles=${raw.world.failedTiles}, far=${raw.world.failedFar})`)
  }
  if (raw.scene.tool !== 'Holstered') {
    throw new Error(`Shot ${shot.name}: held tool was not hidden (tool=${raw.scene.tool})`)
  }

  return { raw, plan, elapsedMs: Date.now() - t0 }
}

/**
 * Photograph one or more shots in the running game and write `<name>.png` and `<name>.json`
 * (plus `<name>.depth` and `<name>.cells.bin` when `depth: true`) into `outDir`.
 */
export async function photographShots(shots, options = {}) {
  if (!Array.isArray(shots) || !shots.length) {
    throw new Error('photographShots: expected a non-empty array of shots')
  }
  const outDir = resolve(options.outDir ?? join(homedir(), '.cache', 'vw-1867', 'photographs'))
  const distDir = resolve(options.distDir ?? DEFAULT_DIST)
  const defaultHour = options.hour ?? 14
  const defaultDepth = Boolean(options.depth)
  const defaultForceResample = Boolean(options.resample)
  const useOverlay = Boolean(options.overlay)
  const timeout = Number(options.timeout ?? process.env.RECON_TIMEOUT ?? 120_000)
  const defaultCellsTables = normalizeCellsList(options.cells, options.cellsKey)

  if (!existsSync(join(distDir, 'sf', 'index.html'))) {
    throw new Error(`Dist directory is missing sf/index.html: ${distDir}`)
  }
  mkdirSync(outDir, { recursive: true })

  let releaseFromDist = null
  try {
    releaseFromDist = JSON.parse(readFileSync(join(distDir, 'sf', 'current.json'), 'utf8')).release ?? null
  } catch { /* read from page instead */ }
  const engineCommit = detectEngineCommit()

  const site = useOverlay
    ? await overlay(distDir, ENGINE_DIR)
    : await plain(distDir, '127.0.0.1', 0)

  const giveTurn = await turn()
  let browser = null
  let session = null
  let loadedSig = null
  let loadedCellSummary = { loaded: 0, equal: 0, allEqual: true, chunks: 0, files: [] }
  const results = []

  try {
    browser = await launchChrome()
    for (const shot of shots) {
      if (!shot?.name || !Array.isArray(shot.centre) || shot.centre.length !== 3) {
        throw new Error(`Invalid shot entry: ${JSON.stringify(shot)}`)
      }
      const hour = shot.hour ?? defaultHour
      const wantDepth = shot.depth ?? defaultDepth
      const forceResample = Boolean(shot.forceResample ?? defaultForceResample)
      const shotTables = shot.cells !== undefined
        ? normalizeCellsList(shot.cells, shot.cellsKey)
        : defaultCellsTables
      const sig = cellsSignature(shotTables)

      // Open a fresh page if none is open or if this shot requires a different cells table than currently loaded.
      if (!session || sig !== loadedSig) {
        if (session) {
          await session.context.close()
          session = null
        }
        session = await openWorldPage(browser, site.url, { ...shot, forceResample }, hour, timeout)
        loadedCellSummary = await applyAndVerifyCells(session.page, shotTables, timeout)
        loadedSig = sig
      }

      const { raw, plan, elapsedMs } = await captureOneShot(session.page, shot, {
        hour, wantDepth, forceResample, timeout,
      })

      if (session.pageErrors.length || session.httpErrors.length) {
        throw new Error(
          `Shot ${shot.name}: runtime errors: ${JSON.stringify({ pageErrors: session.pageErrors, httpErrors: session.httpErrors })}`,
        )
      }

      const safeName = basename(String(shot.name))
      const pngPath = join(outDir, `${safeName}.png`)
      const jsonPath = join(outDir, `${safeName}.json`)
      writeFileSync(pngPath, Buffer.from(raw.pngBase64, 'base64'))

      let depthMeta = null
      if (raw.depthOut) {
        const depthPath = join(outDir, `${safeName}.depth`)
        const cellsPath = join(outDir, `${safeName}.cells.bin`)
        writeFileSync(depthPath, Buffer.from(raw.depthOut.depthBase64, 'base64'))
        writeFileSync(cellsPath, Buffer.from(raw.depthOut.cellsBase64, 'base64'))
        depthMeta = {
          depthFile: `${safeName}.depth`,
          cellsFile: `${safeName}.cells.bin`,
          w: raw.depthOut.w,
          h: raw.depthOut.h,
          visDims: raw.depthOut.visDims,
          format: {
            depth: 'uint16le_dm_ray_range_0_miss',
            cells: 'int32le_xyzk_per_pixel_kind0_miss',
          },
          hitPixels: raw.depthOut.hitPixels,
          totalPixels: raw.depthOut.totalPixels,
          hitShare: Math.round((raw.depthOut.hitPixels / Math.max(1, raw.depthOut.totalPixels)) * 10000) / 10000,
        }
      }

      const sidecar = {
        name: safeName,
        image: `${safeName}.png`,
        capturedAt: new Date().toISOString(),
        elapsedMs,
        release: raw.release ?? releaseFromDist,
        engineCommit,
        dist: distDir,
        overlay: useOverlay,
        scene: raw.scene,
        projection: {
          mode: raw.mode,
          resampled: raw.resampled,
          requested: {
            w: Math.round(shot.w),
            h: Math.round(shot.h),
            f: Number(shot.f),
            tanHalf: plan.wantTanHalf,
            fovYDeg: plan.wantFovYDeg,
            fovXDeg: plan.wantFovXDeg,
          },
          rendered: raw.rendered,
          camera: {
            centre: shot.centre.map(Number),
            heading: Number(shot.heading),
            pitch: Number(shot.pitch),
            roll: 0,
            eyeCells: raw.camera.eyeCells,
            forward: raw.camera.forward,
            right: raw.camera.right,
            up: raw.camera.up,
          },
        },
        cells: loadedCellSummary,
        world: raw.world,
        ...(depthMeta ? { depth: depthMeta } : {}),
      }
      writeFileSync(jsonPath, JSON.stringify(sidecar, null, 2) + '\n')
      results.push({ name: safeName, pngPath, jsonPath, sidecar })
    }
    return results
  } finally {
    if (session) await session.context.close().catch(() => {})
    if (browser) await browser.close().catch(() => {})
    giveTurn()
    site.stop()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: opts } = parseArgs({
    args: process.argv.slice(2),
    options: {
      help: { type: 'boolean', short: 'h' },
      shots: { type: 'string' },
      out: { type: 'string' },
      dist: { type: 'string' },
      cells: { type: 'string', multiple: true },
      'cells-key': { type: 'string' },
      hour: { type: 'string' },
      depth: { type: 'boolean' },
      overlay: { type: 'boolean' },
      resample: { type: 'boolean' },
      timeout: { type: 'string' },
      name: { type: 'string' },
      centre: { type: 'string' },
      heading: { type: 'string' },
      pitch: { type: 'string' },
      w: { type: 'string' },
      h: { type: 'string' },
      f: { type: 'string' },
    },
  })
  if (opts.help || (!opts.shots && !opts.centre)) {
    console.log(
      'Usage:\n' +
      '  node engine/bay/recon/photograph.ts --shots <shots.json> --out <dir> [--cells path[:key]] [--dist <dir>] [--hour 14] [--depth] [--overlay] [--resample] [--timeout 120000]\n' +
      '  node engine/bay/recon/photograph.ts --name <name> --centre x,y,z --heading <rad> --pitch <rad> --w <px> --h <px> --f <px> --out <dir> [options]',
    )
    process.exit(opts.help ? 0 : 2)
  }

  let shots
  if (opts.shots) {
    const raw = JSON.parse(readFileSync(resolve(String(opts.shots)), 'utf8'))
    shots = Array.isArray(raw) ? raw : raw.shots
  } else {
    shots = [{
      name: String(opts.name ?? 'shot'),
      centre: String(opts.centre).split(',').map(Number),
      heading: Number(opts.heading),
      pitch: Number(opts.pitch),
      w: Number(opts.w),
      h: Number(opts.h),
      f: Number(opts.f),
    }]
  }

  const cellsList = (opts.cells ?? []).flatMap((s) => s.split(',').filter(Boolean))
  const results = await photographShots(shots, {
    outDir: opts.out ? resolve(String(opts.out)) : undefined,
    distDir: opts.dist ? resolve(String(opts.dist)) : undefined,
    cells: cellsList.length ? cellsList : undefined,
    cellsKey: opts['cells-key'],
    hour: opts.hour !== undefined ? Number(opts.hour) : 14,
    depth: Boolean(opts.depth),
    overlay: Boolean(opts.overlay),
    resample: Boolean(opts.resample),
    timeout: opts.timeout !== undefined ? Number(opts.timeout) : 120_000,
  })
  for (const r of results) {
    const s = r.sidecar
    console.log(
      `${r.name}: ${s.projection.requested.w}x${s.projection.requested.h} f=${s.projection.requested.f} ` +
      `mode=${s.projection.mode} cells=${s.cells.equal}/${s.cells.loaded} ` +
      `elapsed=${(s.elapsedMs / 1000).toFixed(2)}s -> ${r.pngPath}`,
    )
  }
}
