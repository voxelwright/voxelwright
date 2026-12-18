#!/usr/bin/env node
// Capture pixel-aligned game frames at exact street-photograph pinhole cameras (#1867).
//
//   node engine/bay/recon/photograph.mjs --shots shots.json --out ~/.cache/vw-1867/out \
//     [--cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor] [--dist ~/.cache/vw-1867/dist-base] \
//     [--hour 14] [--depth] [--overlay] [--resample] [--timeout 120000]
//
// Or a single shot on the command line:
//   node engine/bay/recon/photograph.mjs --name b01 --centre 50973.03,21.62,70832.89 \
//     --heading 1.7456 --pitch 0.18 --w 1200 --h 1200 --f 800 --hour 14 \
//     --cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor --out ~/.cache/vw-1867/out
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { plain } from '../../player/serve.mjs'
import { launchChrome, turn } from '../../test/kit.mjs'
import { overlay } from '../../test/sf-overlay.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = resolve(HERE, '../..')
const DEFAULT_DIST = process.env.ENGINE_SF_DIST || join(homedir(), '.cache', 'vw-1867', 'dist-base')
/** The waits this had before December 17, 2026, which take the picture behind the loading cover: for colab_draw.py --old-waits only. */
const OLD_WAITS = process.env.RECON_OLD_WAITS === '1'
/** For pictures to look at, never to score: one that still moves after two tries is kept, with `settled.agree.moving` in its sidecar. */
const KEEP_MOVING = process.env.RECON_KEEP_MOVING === '1'
// `default` is the neutral look, for holding the paints against a photograph; `c` is what a player sees.
const LOOK = process.env.RECON_STYLE === 'default' ? 'default' : 'c'
const MAX_NATIVE_W = 3840
const MAX_NATIVE_H = 2160
const MAX_NATIVE_PIXELS = 4_200_000
const FOV_HOLD_ASPECT = 16 / 9
const HFOV_CAP_TAN = Math.tan((95 * Math.PI) / 360)
const MAX_SECTORS_PER_EDIT = 128

/** Exact pinhole basis matching `engine/bay/recon/world.py`'s `View`. */
export function cameraBasis(heading, pitch) {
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
export function projectPoint(shot, pointMetres) {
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
export function askFovDeg(wantTanHalf, aspect) {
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
export function planProjection(shot, { forceResample = false } = {}) {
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
function splitCellsPath(spec) {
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
export function loadCellsSpec(spec, fallbackKey = null) {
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

  let flat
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

  const chunks = []
  let cur = []
  let sectors = new Set()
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
    const added = []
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

/** Draws a picture must wait after its last sun tile, resize or move: the bounced light closes a tenth of what is left in about 70. */
const CALM_DRAWS = 240
/** The moment the clouds stand at, in seconds of the page's clock. */
const SKY_SECONDS = 60
/** A picture is the mean of this many, this many draws apart. */
const LOOKS = 24
const LOOK_DRAWS = 12

/**
 * What the page has not finished, read in the page itself (it is sent there, so it closes over nothing). `left` names
 * each thing; empty means a picture may be taken. The page draws behind its loading cover for up to a minute after
 * `seen.whole`, four times a second, with the bounced light and the contact shade still being compiled and some 2,000
 * sun tiles to draw at eight a draw. `engine.frames` counts screen refreshes, drawn or not, so draws are counted by
 * the sun maps' own clock.
 */
function unfinished(calm) {
  const e = globalThis.engine, left = [], s = e?.world?.stats, m = e?.march, sun = m?.sun
  if (!s || !sun) return { left: ['page'], state: {} }
  const gate = e.bootGate, comp = e.pipelines, gi = e.gi?.stats?.() ?? null, far = e.far?.stats
  if (gate?.stage === 'failed') throw new Error(`the page's boot failed: ${JSON.stringify(gate.requiredFailed)}`)
  // A tile whose box of the world moved counts as drawn until it is drawn again: `when` is 0 on it. Only the tiles round
  // the eye are ever drawn again, and the shader looks at no other.
  const eye = e.view().eye, along = (axis) => eye[0] * axis[0] + eye[1] * axis[1] + eye[2] * axis[2]
  let aged = 0
  // `SUN_TILE` (64 cells) of engine/page/sun.ts, doubled each level.
  for (let L = 0; L < sun.levels; L++) {
    const step = 64 * 2 ** L, cx = Math.floor(along(sun.u) / step), cy = Math.floor(along(sun.v) / step), held = sun.held[L]
    for (let i = 0; i < sun.tiles * sun.tiles; i++) {
      if (!((sun.drawn[L][i >> 5] >>> (i & 31)) & 1) || sun.when[L][i] !== 0) continue
      if (Math.abs(held[i * 2] - cx) <= sun.around && Math.abs(held[i * 2 + 1] - cy) <= sun.around) aged++
    }
  }
  const put = (name, still) => { if (still) left.push(name) }
  put('boot', gate && !gate.dismissed)
  put('sky controls', typeof e.realmControls?.sky?.set !== 'function')
  put('sectors', s.wanted !== 0 || s.stale !== 0 || !(s.ready > 0) || Boolean(e.settling) || e.dropping !== 0)
  put('held clouds', globalThis.__reconHeld !== true)
  put('glass', m.glassReady === false)
  put('far tiles', (far?.coming ?? 0) !== 0)
  put('shaders', (comp?.playCompilesPending ?? 0) !== 0 || m.shadeDrawn?.wanted === false)
  put('sign pictures', (e.placements?.stats?.().waiting ?? 0) !== 0)
  put('sun tiles', sun.undrawn !== 0 || sun.spoiled !== 0 || aged !== 0)
  put('bounced light', e.gi && !e.gi.active)
  // What the light is still catching up with: draws start again when any of this changes.
  const key = [left.join(), gi?.resets, gi?.reallocs, comp?.idleQueuePending, s.ready, m.shadeDrawn?.key, far?.held, e.volClouds?.active, e.froxelFog?.active, m.gtaoRan, m.restirRan].join('|')
  const was = globalThis.__recon ??= { key: '', at: 0 }
  if (was.key !== key) { was.key = key; was.at = sun.clock }
  const draws = sun.clock - was.at
  put('light', draws < calm)
  return { left, state: { draws, clock: sun.clock, undrawn: sun.undrawn, spoiled: sun.spoiled, aged, wanted: s.wanted, stale: s.stale, ready: s.ready, far: far?.coming, gate: gate && [gate.stage, gate.ready, gate.dismissed], compiled: comp?.totalCompiled, pending: comp?.playCompilesPending, idle: comp?.idleQueuePending, gi: gi && [gi.frames, gi.resets, gi.reallocs], clouds: e.volClouds?.active, fog: e.froxelFog?.active, contact: m.gtaoRan, lamps: m.restirRan, at: Math.round(performance.now()) } }
}

/** Wait until the page says it is finished, or fail with what is left and its state. */
export async function finished(page, calm, timeout, label, only = null) {
  const until = Date.now() + timeout
  let told = Date.now()
  for (;;) {
    const now = await page.evaluate(unfinished, calm)
    if (only) now.left = now.left.filter((what) => only.includes(what))
    if (!now.left.length) { console.warn(`photograph: ${label} finished after ${((timeout - (until - Date.now())) / 1000).toFixed(1)} s`); return now.state }
    if (Date.now() > until) throw new Error(`${label}: never settled, still waiting for ${now.left.join(', ')}; state=${JSON.stringify(now.state)}`)
    if (Date.now() - told > 10_000) { told = Date.now(); console.warn(`photograph: ${label} waits for ${now.left.join(', ')} ${JSON.stringify(now.state)}`) }
    await page.waitForTimeout(100)
  }
}

/**
 * The picture itself: the mean of `LOOKS` pictures, `LOOK_DRAWS` draws apart. Settled bounced light still shimmers, one
 * ray a pixel in a new pattern each draw, so two single draws differ by .6 of 255 for ever. The means of the first and the
 * second half must agree within `limit`: whatever the page does not count, this still sees it move. The mean is left in
 * the page as `__reconMean` for the capture. Noise alone puts halves of 12 up to .4 apart on a shaded front, and two whole
 * pictures of 24 less than that by the root of two.
 */
async function average(page, timeout, label, limit = { mean: 0.5, over: 0.0005 }) {
  const until = Date.now() + timeout
  for (let tries = 1; ; tries++) {
    const diff = await page.evaluate(async ({ source, looks, draws }) => {
      const e = globalThis.engine, apart = new Function(`return (${source})`)()
      const canvas = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      const w = canvas.width, h = canvas.height, flat = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })
      const half = [new Uint32Array(w * h * 4), new Uint32Array(w * h * 4)], began = e.march.sun.clock
      for (let i = 0, next = began + 1; i < looks; i++) {
        const [url, at] = await new Promise((done, fail) => {
          const timer = setTimeout(() => { off(); fail(new Error('the page stopped drawing')) }, 15_000)
          const off = e.watch(() => {
            if (e.march.sun.clock < next) return
            off()
            clearTimeout(timer)
            queueMicrotask(() => done([canvas.toDataURL('image/png'), e.march.sun.clock]))
          })
        })
        next = at + draws
        const img = new Image()
        img.src = url
        await img.decode()
        if (img.width !== w || img.height !== h) return { mean: 255, over: 1 }
        flat.drawImage(img, 0, 0)
        const { data } = flat.getImageData(0, 0, w, h), sum = half[i < looks / 2 ? 0 : 1]
        for (let k = 0; k < data.length; k++) sum[k] += data[k]
      }
      const each = half.map((sum) => Float32Array.from(sum, (v) => v / (looks / 2)))
      const diff = { ...apart(...each), draws: e.march.sun.clock - began, looks }
      // Where it moves: the busiest squares of 1/16 of the picture, as [left, top, pixels over 16 apart].
      const side = Math.ceil(w / 16), squares = new Map()
      for (let k = 0; k < each[0].length; k += 4) {
        if (Math.max(...[0, 1, 2].map((c) => Math.abs(each[0][k + c] - each[1][k + c]))) <= 16) continue
        const x = Math.floor(((k / 4) % w) / side) * side, y = Math.floor(Math.floor(k / 4 / w) / side) * side
        squares.set(`${x},${y}`, (squares.get(`${x},${y}`) ?? 0) + 1)
      }
      diff.where = [...squares].sort((p, q) => q[1] - p[1]).slice(0, 8).map(([at, n]) => [...at.split(',').map(Number), n])
      const out = flat.createImageData(w, h)
      for (let k = 0; k < out.data.length; k++) out.data[k] = Math.round((each[0][k] + each[1][k]) / 2)
      const still = document.createElement('canvas')
      still.width = w
      still.height = h
      still.getContext('2d').putImageData(out, 0, 0)
      globalThis.__reconMean = still.toDataURL('image/png')
      return diff
    }, { source: apart.toString(), looks: LOOKS, draws: LOOK_DRAWS })
    if (diff.mean <= limit.mean && diff.over <= limit.over) return { ...diff, tries }
    console.warn(`photograph: ${label} still moves: halves ${diff.mean.toFixed(3)} of 255 and ${(diff.over * 100).toFixed(3)}% over 16 apart, ${diff.draws} draws, most in [left, top, pixels] ${JSON.stringify(diff.where)}`)
    if (KEEP_MOVING && tries > 1) return { ...diff, tries, moving: true }
    if (Date.now() > until) {
      const now = await page.evaluate(unfinished, CALM_DRAWS)
      throw new Error(`${label}: the picture keeps moving, its two halves differ by ${diff.mean.toFixed(3)} of 255 and ${(diff.over * 100).toFixed(3)}% of pixels by over 16; state=${JSON.stringify(now)}`)
    }
  }
}

/** How far two canvases of one size are apart: mean of 255, and the share of pixels with a channel over 16 apart. */
function apart(a, b) {
  let sum = 0, over = 0
  for (let i = 0; i < a.length; i += 4) {
    const r = Math.abs(a[i] - b[i]), g = Math.abs(a[i + 1] - b[i + 1]), u = Math.abs(a[i + 2] - b[i + 2])
    sum += r + g + u
    if (Math.max(r, g, u) > 16) over++
  }
  return { mean: sum / (a.length / 4 * 3), over: over / (a.length / 4) }
}

export async function openWorldPage(browser, siteUrl, shot, hour, timeout) {
  const plan = planProjection(shot, { forceResample: Boolean(shot.forceResample) })
  const context = await browser.newContext({
    viewport: { width: plan.renderW, height: plan.renderH },
    deviceScaleFactor: 1,
  })
  const page = await context.newPage()
  const pageErrors = []
  const httpErrors = []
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
    style: LOOK,
    tier: 'desktop',
    quality: 'high',
    at: shot.centre.join(','),
    look: `${yawDeg},${pitchDeg}`,
    fov: String(plan.fovAskDeg),
    hour: String(hour),
    // Compile what this view needs when it needs it, not every variant of the game behind the cover first.
    ...(OLD_WAITS ? {} : { shader_warm: '0' }),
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

  // The loading cover goes when the page's own boot gate says so. Until then it draws four times a second, without
  // the bounced light, and the sky's controls may not be there to be set.
  if (!OLD_WAITS) await Promise.race([finished(page, 0, timeout, 'the page', ['boot', 'sky controls']), broke])

  // Hide all DOM HUD layers (never match `html[data-hud]`!) and enforce clean fly-camera state.
  await page.addStyleTag({
    content: '#hud, #aim, #boom, #tools, #over, #where, #loading, #realm, #first, #lobby-tag { display: none !important; visibility: hidden !important; }',
  })
  await page.evaluate((hold) => {
    const e = globalThis.engine
    if (hold !== null) {
      // Clouds drift over the sky and over every pane that mirrors it. The marcher and the cloud pass are told one moment.
      const { march, volClouds } = e, draw = march.draw
      march.draw = function (encoder, to, view, flags, time, ...rest) { globalThis.__reconHeld = true; return draw.call(this, encoder, to, view, flags, hold, ...rest) }
      if (volClouds?.update) { const update = volClouds.update; volClouds.update = function (encoder, params) { params.time = hold; return update.call(this, encoder, params) } }
    }
    // Trees sway in the wind and leaves blow through the picture, some before the sky: on December 17, 2026 nearly all that
    // still moved in five of six pictures was trees.
    if (hold !== null) for (const what of ['wind', 'ambientAir']) e.off.add(what)
    if (e.me?.on) e.me.walk(false)
    e.pickTool?.(-1)
    if (e.street) e.street.enabled = false
    if (e.neighborhood) e.neighborhood.enabled = false
    if (e.march && 'sparseVis' in e.march) e.march.sparseVis = false
    e.taa.enabled = false
    e.taa.sharpness = 0
    e.scale = 1
  }, OLD_WAITS ? null : SKY_SECONDS)

  return { context, page, pageErrors, httpErrors }
}

async function applyAndVerifyCells(page, tables, timeout) {
  if (!tables.length) {
    return { loaded: 0, equal: 0, allEqual: true, chunks: 0, files: [] }
  }
  const allChunks = []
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
  }, tables.map((t) => Array.from(t.runs)))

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

/**
 * Which of two loads the page looks like from here on. The far model's list comes while the world is streaming. Columns of
 * the levels it covers (`farFrom` and up) asked for before it are made, later ones are left empty for good, so how fast a
 * page loaded decides. `made` makes them all, `skipped` leaves out every one the list covers. Nothing drawn may differ.
 */
async function loadAs(page, order) {
  if (order !== 'made' && order !== 'skipped') throw new Error(`far_columns is made or skipped, not ${order}`)
  const left = await page.evaluate(async (order) => {
    const e = globalThis.engine, w = e.world, far = w.levels.filter((l) => l.index >= w.farFrom)
    const covered = globalThis.__reconCovered ??= w.farCovered
    if (!far.length || !covered) return 'this page has no far model over its coarse levels'
    w.farCovered = order === 'made' ? null : covered
    w.refreshFar(-1e8, -1e8, 1e8, 1e8)
    const until = performance.now() + 60_000
    // 3 is READY (engine/page/world-slots.ts).
    while (far.some((l) => l.state.some((s) => s !== 3))) {
      if (performance.now() > until) return 'its coarse levels did not come back in 60 s'
      await new Promise((r) => setTimeout(r, 100))
    }
    const empty = far.reduce((n, l) => n + l.provisional.reduce((m, v) => m + (v === 1), 0), 0)
    if ((order === 'skipped') !== empty > 0) return `${empty} sectors are left out`
    e.march.sun.spoilAll()
    e.gi?.reset?.()
    return null
  }, order)
  if (left) throw new Error(`far_columns ${order}: ${left}`)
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
    globalThis.__recon = undefined
    globalThis.__reconMean = undefined
    return e.frames ?? 0
  }, { centre: shot.centre, heading: shot.heading, pitch: shot.pitch, fovAskDeg: plan.fovAskDeg, hour })
  if (shot.far_columns) await loadAs(page, shot.far_columns)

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
  // The same waits for a first picture and for one after another camera.
  const settled = OLD_WAITS ? null : { ...await finished(page, CALM_DRAWS, timeout, `Shot ${shot.name}`), agree: await average(page, timeout, `Shot ${shot.name}`) }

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
    const rawDataUrl = globalThis.__reconMean ?? worldCanvas.toDataURL('image/png')

    // Queue GPU readback of vis0Texture & vis1Texture immediately while this exact frame's vis buffers are resident.
    let visRead = null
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

    const toB64 = (bytes) => {
      let s = ''
      for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      return btoa(s)
    }

    // Separable Lanczos-3 resampler for exact pinhole alignment when native 1:1 could not be used.
    const lanczos3 = (x) => {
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
    const gpu = e.gpu?.device?.adapterInfo
    return {
      adapter: gpu ? { vendor: gpu.vendor, architecture: gpu.architecture, device: gpu.device, description: gpu.description, fallback: Boolean(gpu.isFallbackAdapter) } : null,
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
        style: new URLSearchParams(location.search).get('style'),
        rain: e.rain,
        fog: e.fog,
        tool: e.tool,
        hudHidden: true,
        streetEnabled: Boolean(e.street?.enabled),
        peopleCount: e.folk?.count ?? 0,
        names: e.placements?.stats?.().names ?? 0,
        facesDrawn: e.placements?.stats?.().drawn ?? 0,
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

  return { raw, plan, settled, elapsedMs: Date.now() - t0 }
}

/**
 * Photograph one or more shots in the running game and write `<name>.png` and `<name>.json`
 * (plus `<name>.depth` and `<name>.cells.bin` when `depth: true`) into `outDir`. `host` goes to the file host
 * (`plain`'s options) and `launch` starts the browser in place of `launchChrome`, both for colab_draw.mjs.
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
    : await plain(distDir, '127.0.0.1', 0, options.host)

  const giveTurn = await turn()
  let browser = null
  let session = null
  let loadedSig = null
  let loadedCellSummary = { loaded: 0, equal: 0, allEqual: true, chunks: 0, files: [] }
  const results = []

  try {
    browser = await (options.launch ?? launchChrome)()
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

      const { raw, plan, settled, elapsedMs } = await captureOneShot(session.page, shot, {
        hour, wantDepth, forceResample, timeout,
      })

      if (session.pageErrors.length || session.httpErrors.length) {
        throw new Error(
          `Shot ${shot.name}: runtime errors: ${JSON.stringify({ pageErrors: session.pageErrors, httpErrors: session.httpErrors })}`,
        )
      }

      // The host knows files by their ending: one it did not know (.jpg, December 17, 2026) was "not found" though it
      // was there, and every shop sign was drawn blank.
      const denied = [...new Set((site.asked ?? []).filter((a) => a.status === 404 && existsSync(join(distDir, a.path))).map((a) => a.path))]
      const hung = join(distDir, 'sf', 'names', 'names.json')
      const names = existsSync(hung) ? JSON.parse(readFileSync(hung, 'utf8')).names.length : 0
      if (raw.scene.names !== names) throw new Error(`Shot ${shot.name}: the build has ${names} shop names and the page hung ${raw.scene.names}`)
      if (denied.length) throw new Error(`Shot ${shot.name}: the host refused ${denied.length} files the build has: ${denied.slice(0, 5).join(', ')}`)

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
        settled,
        release: raw.release ?? releaseFromDist,
        engineCommit,
        adapter: raw.adapter,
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
      '  node engine/bay/recon/photograph.mjs --shots <shots.json> --out <dir> [--cells path[:key]] [--dist <dir>] [--hour 14] [--depth] [--overlay] [--resample] [--timeout 120000]\n' +
      '  node engine/bay/recon/photograph.mjs --name <name> --centre x,y,z --heading <rad> --pitch <rad> --w <px> --h <px> --f <px> --out <dir> [options]',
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
