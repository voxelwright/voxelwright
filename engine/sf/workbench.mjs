#!/usr/bin/env node
// Warm Asset Workbench CLI daemon & client (#584, #630):
// Keeps one headless WebGPU Chrome `?stage=workbench` session + Studio Bridge + `serve.mjs` warm
// using worktree-scoped state/assets (`<worktree>/.voxelwright/workbench/`), with:
//   - Rich Pixel-to-Cause single-pixel & box shader inspector (`pick`)
//   - Live hot-swappable shader uniform knobs (`knobs`) & fast cropped sweeps (`sweep`)
//   - Targeted crops (`--crop`) & automatic 3-panel before|after|4x-diff PNGs (`--baseline`)
//   - One bulletproof CLI entry (`run` / `check`) with auto-start, auto-reload, and loud error checks.
import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strobeMask, strobePhase } from '../page/workbench-camera.ts'
import { capturePinProblems } from './capture-pins.mjs'
import { readPng, writePng } from './detail.mjs'
import { HUSK_MAGIC } from './husk-read.mjs'
import { readContainer } from './oracle-diff.mjs'
import {
  DEFAULT_HERO_GLB,
  WORKBENCH_SUITES,
  resolveShotRoiCrops,
  resolveWorkbenchShot,
  resolveWorkbenchSuite,
} from './workbench-suites.mjs'
import { HERO_VEHICLES, heroBakeOptions, heroVehicle } from './hero-vehicles.mjs'
import { amberGate, amberOver } from './lamp-look.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * The commit a workbench run was made from and whether its tree had changes (`git status --porcelain`), read in this
 * checkout (never the caller's cwd), so a manifest says what made its frames. `sha` null outside a git checkout.
 */
export function gitStamp(cwd = here) {
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  const head = git('rev-parse', 'HEAD')
  if (head.status !== 0) return { sha: null, dirty: null }
  const status = git('status', '--porcelain')
  return { sha: head.stdout.trim(), dirty: status.status === 0 ? status.stdout.trim().length > 0 : null }
}
export const ENGINE_ROOT = resolve(here, '..')
export const WORKTREE_ROOT = resolve(ENGINE_ROOT, '..')
export const WORKBENCH_ROOT = join(WORKTREE_ROOT, '.voxelwright', 'workbench')
export const DEFAULT_STATE = join(WORKBENCH_ROOT, 'daemon.json')
export const DEFAULT_LOG = join(WORKBENCH_ROOT, 'daemon.log')
export const DEFAULT_ASSETS_DIR = join(WORKBENCH_ROOT, 'assets')
export const DEFAULT_RENDERS_DIR = join(WORKBENCH_ROOT, 'renders')
/** The Richter K3 (`suv`) bake pose (#696); every hero's own is its sf/hero-vehicles.mjs entry's `pose`. */
/** The pose a source that is no hero is baked and oracled in: the Richter K3's. */
export const DEFAULT_HERO_POSE = HERO_VEHICLES.suv.pose
/** Under ~/.cache, not /tmp: /tmp is a 16 GB tmpfs that heavy jobs filled (#584). */
export const DIFF_ORACLE_ROOT = join(homedir(), '.cache', 'vw-workbench', 'diff-oracle')
export const DIFF_ORACLE_SHOTS = Object.freeze(['podium-white-3q', 'podium-white-front', 'podium-white-rear'])

const BOOL_FLAGS = new Set([
  'detached',
  'offline',
  'keep',
  'swap',
  'no-cache',
  'no-provenance',
  'unlocked',
  'help',
  'wait',
  'restore',
  'reset',
  'get',
  'bake',
  'bake-hero',
  'hero-only',
  'crops',
  'no-reload',
  'static',
  'primary-only',
  'allow-blank',
  'no-surface-mask',
])

export function parseWorkbenchArgs(argv = process.argv.slice(2)) {
  const args = [...argv]
  const flag = (name, fallback = undefined) => {
    const eq = args.find((a) => a.startsWith(`--${name}=`))
    if (eq) return eq.slice(name.length + 3)
    const i = args.indexOf(`--${name}`)
    return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : fallback
  }
  const hasFlag = (name) => args.includes(`--${name}`)
  // VW_WORKBENCH_STATE: the heavy queue (engine/heavy.mjs) gives every job a state file of its own, so a job never
  // reuses a daemon another job or lane started, from other code.
  const statePath = resolve(flag('state', process.env.VW_WORKBENCH_STATE || DEFAULT_STATE))
  const positionals = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      if (!a.includes('=') && args[i + 1] !== undefined && !args[i + 1].startsWith('--') && !BOOL_FLAGS.has(a.slice(2))) i++
      continue
    }
    positionals.push(a)
  }
  return { args, cmd: positionals[0], positionals, flag, hasFlag, statePath }
}

export function formatUsage() {
  return [
    'Usage: node engine/sf/workbench.mjs <command> [args]',
    '  run <suite|spec.json> [--out <dir>] [--shots s1,s2] [--bake|--bake-hero] [--glb <glb>] [--baseline <dir>] [--crop u0,v0,u1,v1|px:x,y,w,h] [--crops] [--refs <dir>] [--knobs <json|@file>] [--no-reload] [--allow-blank] [--oracle <dir>|--no-oracle] [--no-gates] [--strict] [--keep]  (an <id>-all suite ends with the diff oracle and the gates\' scorecard; it fails the run only on a blocking gate, `--strict` on any)',
    '  check [--static] [--no-reload] [--state <file>]',
    '  serve [--port 0] [--workbench-dir <dir>] [--viewport 1280,720] [--idle 1800] [--detached] [--state <file>] [--log <file>]',
    '  reload [--wait] [--restore] [--timeout <ms>] [--state <file>]',
    '  bake <glb> --id <id> [--type vehicle|piece] [--masks <dir>] [--export-masks <dir>] [--hero-only] [--no-cache] [--no-provenance] [--swap] [--offline] [--out-dir <dir>]',
    '  load <fileOrUrl> [--id <id>] [--type vehicle|piece] [--variant <v>] [--core <car-core.json>]',
    '  shot <out.png> [--preset <name>] [--debug beauty|role|material|atlas|normal|deform] [--light <preset>] [--rig-yaw <deg>] [--env podium|city] [--hour <h>] [--scenario <name>] [--variant <v>] [--crop u0,v0,u1,v1|px:x,y,w,h] [--crops] [--baseline <dir|png>] [--probe-size 64|128|256] [--crash-mode field] [--no-surface-mask] [--strobe off|red|blue|both] [--paint r,g,b] [--lamps head,brake] [--allow-blank]',
    '  knobs [<json|@file>|--reset|--get]',
    '  sweep --knob <name> --values v1,v2,v3 --shot <shotName> [--crop u0,v0,u1,v1|px:x,y,w,h] --out <dir>',
    '  light <preset|json> [--rig-yaw <deg>] [--sun-az <deg>] [--sun-el <deg>] [--gloss <0..1>] [--void <0..1>] [--overcast <0..1>]',
    '  env <podium|city>',
    '  pick [u] [v] | pick --box u0,v0,u1,v1 [--grid 5]',
    '  state <action> [jsonParams]',
    '  mask <maskDir> <view> <op> --class <cls> [--rect x,y,w,h] [--circle cx,cy,r] [--points x,y;...] [--start x,y] [--swap --glb <glb> --id <id>]',
    '  diff-oracle [--shots s1,s2] [--asset <car.json>|--bake] [--glb <glb>] [--out <dir>] [--baseline <defects.json>] [--ss 1..4] [--top 8] [--no-reload]',
    '  inspect <car.json> [--atlas-out <dir>] [--bg r,g,b]',
    '  batch <spec.json>',
    '  stop [--state <file>]',
  ].join('\n')
}

export function buildReloadUrl(currentHref, st, nonce = Date.now()) {
  const fallback = `${st.serverUrl}/city?seat=1&scale=1&studio=1&headless=1&fly=0&stage=workbench&people=0&fire=0&hour=12.5`
  let url
  try {
    url = typeof currentHref === 'string' && /^https?:\/\//.test(currentHref) ? new URL(currentHref) : new URL(fallback)
  } catch {
    url = new URL(fallback)
  }
  url.searchParams.set('studio', '1')
  url.searchParams.set('headless', '1')
  url.searchParams.set('stage', 'workbench')
  url.searchParams.set('_r', String(nonce))
  url.hash = new URLSearchParams({
    studio: st.studioUrl,
    secret: st.secret,
    session: st.sessionId,
  }).toString()
  return url.toString()
}

/** Parses `--crop u0,v0,u1,v1` (normalized 0..1) or `--crop px:x,y,w,h` into an integer pixel rectangle. */
export function parseCropRect(spec, width, height) {
  if (!spec) return null
  const raw = String(spec).trim()
  if (!raw) return null
  if (raw.startsWith('px:')) {
    const parts = raw.slice(3).split(',').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid pixel crop "${spec}". Expected px:x,y,w,h`)
    }
    const x = Math.max(0, Math.min(width - 1, Math.floor(parts[0])))
    const y = Math.max(0, Math.min(height - 1, Math.floor(parts[1])))
    const w = Math.max(1, Math.min(width - x, Math.round(parts[2])))
    const h = Math.max(1, Math.min(height - y, Math.round(parts[3])))
    return { x, y, w, h }
  }
  const parts = raw.split(',').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid normalized crop "${spec}". Expected u0,v0,u1,v1 (0..1) or px:x,y,w,h`)
  }
  const u0 = Math.max(0, Math.min(1, Math.min(parts[0], parts[2])))
  const v0 = Math.max(0, Math.min(1, Math.min(parts[1], parts[3])))
  const u1 = Math.max(0, Math.min(1, Math.max(parts[0], parts[2])))
  const v1 = Math.max(0, Math.min(1, Math.max(parts[1], parts[3])))
  const x = Math.max(0, Math.min(width - 1, Math.floor(u0 * width)))
  const y = Math.max(0, Math.min(height - 1, Math.floor(v0 * height)))
  const x1 = Math.max(x + 1, Math.min(width, Math.ceil(u1 * width)))
  const y1 = Math.max(y + 1, Math.min(height, Math.ceil(v1 * height)))
  return { x, y, w: x1 - x, h: y1 - y }
}

/** Extracts an RGBA sub-rectangle from a decoded PNG `{ width, height, data }`. */
export function cropRgbaImage(img, rect) {
  if (!rect) return img
  const { x, y, w, h } = rect
  const out = new Uint8Array(w * h * 4)
  for (let row = 0; row < h; row++) {
    const srcOff = ((y + row) * img.width + x) * 4
    out.set(img.data.subarray(srcOff, srcOff + w * 4), row * w * 4)
  }
  return { width: w, height: h, data: out }
}

/** Exact integer nearest-neighbor magnification (`scale >= 1`) with zero blurring/interpolation. */
export function upscaleNearestRgba(img, scale = 4) {
  const s = Math.max(1, Math.round(Number(scale) || 1))
  if (s === 1) return { width: img.width, height: img.height, data: Uint8Array.from(img.data) }
  const outW = img.width * s
  const outH = img.height * s
  const out = new Uint8Array(outW * outH * 4)
  const src = img.data
  for (let y = 0; y < img.height; y++) {
    const rowOut = new Uint8Array(outW * 4)
    for (let x = 0; x < img.width; x++) {
      const si = (y * img.width + x) * 4
      const r = src[si], g = src[si + 1], b = src[si + 2], a = src[si + 3]
      const base = x * s * 4
      for (let k = 0; k < s; k++) {
        const di = base + k * 4
        rowOut[di] = r; rowOut[di + 1] = g; rowOut[di + 2] = b; rowOut[di + 3] = a
      }
    }
    for (let dy = 0; dy < s; dy++) {
      out.set(rowOut, (y * s + dy) * outW * 4)
    }
  }
  return { width: outW, height: outH, data: out }
}

const FONT_5X7 = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00100', '00100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}

export function drawBitmapText(buf, W, H, x0, y0, text, color = [242, 246, 255], scale = 2) {
  const s = Math.max(1, scale | 0)
  let cx = x0
  const up = String(text ?? '').toUpperCase()
  for (let i = 0; i < up.length; i++) {
    const glyph = FONT_5X7[up[i]] ?? FONT_5X7[' ']
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy]
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] !== '1') continue
        for (let dy = 0; dy < s; dy++) {
          const py = y0 + gy * s + dy
          if (py < 0 || py >= H) continue
          for (let dx = 0; dx < s; dx++) {
            const px = cx + gx * s + dx
            if (px < 0 || px >= W) continue
            const o = (py * W + px) * 4
            buf[o] = color[0]; buf[o + 1] = color[1]; buf[o + 2] = color[2]; buf[o + 3] = 255
          }
        }
      }
    }
    cx += 6 * s
  }
}

/**
 * Builds a labeled, bordered RGBA contact sheet from an array of `{ label, img: { width, height, data } }` tiles
 * with zero resampling/blurring (every tile pixel is copied verbatim).
 */
export function buildContactSheetRgba(tiles, { cols, gap = 16, pad = 16, headerH = 28, border = 2 } = {}) {
  if (!Array.isArray(tiles) || !tiles.length) return null
  const numCols = Math.max(1, cols ?? (tiles.length === 1 ? 1 : tiles.length <= 4 ? 2 : 3))
  const rows = []
  for (let i = 0; i < tiles.length; i += numCols) {
    rows.push(tiles.slice(i, i + numCols))
  }
  const rowMetrics = rows.map((row) => {
    const totalW = row.reduce((sum, t) => sum + t.img.width + border * 2, 0) + gap * Math.max(0, row.length - 1)
    const maxH = row.reduce((m, t) => Math.max(m, t.img.height + headerH + border * 2), 0)
    return { totalW, maxH }
  })
  const sheetW = pad * 2 + rowMetrics.reduce((m, r) => Math.max(m, r.totalW), 0)
  const sheetH = pad * 2 + rowMetrics.reduce((s, r) => s + r.maxH, 0) + gap * Math.max(0, rows.length - 1)
  const out = new Uint8Array(sheetW * sheetH * 4)
  // Dark neutral studio slate background.
  for (let i = 0; i < sheetW * sheetH; i++) {
    const o = i * 4
    out[o] = 18; out[o + 1] = 20; out[o + 2] = 26; out[o + 3] = 255
  }

  const fillRect = (rx, ry, rw, rh, rgb) => {
    const x0 = Math.max(0, rx), y0 = Math.max(0, ry)
    const x1 = Math.min(sheetW, rx + rw), y1 = Math.min(sheetH, ry + rh)
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * sheetW + x) * 4
        out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]; out[o + 3] = 255
      }
    }
  }

  let curY = pad
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    let curX = pad
    for (const tile of row) {
      const boxW = tile.img.width + border * 2
      const boxH = tile.img.height + headerH + border * 2
      // Crisp 2px border frame + dark header bar.
      fillRect(curX, curY, boxW, boxH, [72, 82, 100])
      fillRect(curX + border, curY + border, tile.img.width, headerH, [28, 32, 42])
      drawBitmapText(out, sheetW, sheetH, curX + border + 8, curY + border + Math.max(2, Math.floor((headerH - 14) / 2)), tile.label, [242, 246, 255], 2)
      const imgX = curX + border
      const imgY = curY + border + headerH
      for (let y = 0; y < tile.img.height; y++) {
        const srcOff = y * tile.img.width * 4
        const dstOff = ((imgY + y) * sheetW + imgX) * 4
        out.set(tile.img.data.subarray(srcOff, srcOff + tile.img.width * 4), dstOff)
      }
      curX += boxW + gap
    }
    curY += rowMetrics[r].maxH + gap
  }
  return { width: sheetW, height: sheetH, data: out }
}

/**
 * Extracts hero `assetId`'s crops of `shotName` (its entry's `workbench.crops`), upscales each 4x with exact
 * nearest-neighbor, writes `<cropsDir>/<roi>.png`, and returns generated tile metadata + RGBA buffers.
 */
export function extractAndWriteShotRoiCrops(decodedImg, assetId, shotName, cropsDir) {
  const rois = resolveShotRoiCrops(assetId, shotName, decodedImg.width, decodedImg.height)
  if (!rois.length) return []
  mkdirSync(cropsDir, { recursive: true })
  const tiles = []
  for (const r of rois) {
    const cropped = cropRgbaImage(decodedImg, r)
    const up = upscaleNearestRgba(cropped, r.scale)
    const outPath = join(cropsDir, `${r.roi}.png`)
    writeFileSync(outPath, writePng(up.width, up.height, up.data))
    tiles.push({
      roi: r.roi,
      shot: shotName,
      rect: { x: r.x, y: r.y, w: r.w, h: r.h },
      scale: r.scale,
      size: [up.width, up.height],
      path: outPath,
      label: `${r.roi} (${r.scale}x)`,
      img: up,
    })
  }
  return tiles
}

/** Decodes a local `.png` or `.jpg`/`.jpeg` file into `{ width, height, data }` (RGBA Uint8Array) with zero network calls. */
export function decodeImageFileRgba(filePath) {
  const abs = resolve(filePath)
  if (!existsSync(abs)) throw new Error(`Reference image not found: ${abs}`)
  const ext = extname(abs).toLowerCase()
  if (ext === '.png') return readPng(readFileSync(abs))
  if (ext === '.jpg' || ext === '.jpeg') {
    const dj = spawnSync('djpeg', ['-rgb', abs], { maxBuffer: 64 * 1024 * 1024 })
    if (dj.status === 0 && dj.stdout && dj.stdout.length > 16) {
      const buf = dj.stdout
      let i = 0
      const nextToken = () => {
        while (i < buf.length) {
          const c = buf[i]
          if (c === 35) { while (i < buf.length && buf[i] !== 10) i++; continue } // '#' comment
          if (c <= 32) { i++; continue }
          break
        }
        const start = i
        while (i < buf.length && buf[i] > 32 && buf[i] !== 35) i++
        return buf.subarray(start, i).toString('ascii')
      }
      const magic = nextToken()
      const width = Number(nextToken())
      const height = Number(nextToken())
      const maxVal = Number(nextToken())
      if (magic === 'P6' && width > 0 && height > 0 && maxVal === 255) {
        if (i < buf.length && buf[i] <= 32) i++
        const rgbLen = width * height * 3
        if (buf.length - i >= rgbLen) {
          const data = new Uint8Array(width * height * 4)
          for (let p = 0, s = i, d = 0; p < width * height; p++, s += 3, d += 4) {
            data[d] = buf[s]; data[d + 1] = buf[s + 1]; data[d + 2] = buf[s + 2]; data[d + 3] = 255
          }
          return { width, height, data }
        }
      }
    }
    const ff = spawnSync('ffmpeg', ['-v', 'error', '-i', abs, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'], { maxBuffer: 64 * 1024 * 1024 })
    if (ff.status === 0 && ff.stdout && ff.stdout.length > 16) {
      return readPng(ff.stdout)
    }
    throw new Error(`Failed to decode JPEG reference "${abs}" (tried djpeg and ffmpeg)`)
  }
  throw new Error(`Unsupported reference image extension "${ext}" for ${abs}`)
}

/** Scales an RGBA image cleanly with bilinear filtering to fit aspect-preserved inside `boxW x boxH`. */
export function fitImageIntoBoxRgba(img, boxW, boxH, bgRgb = [16, 18, 24]) {
  const out = new Uint8Array(boxW * boxH * 4)
  for (let i = 0; i < boxW * boxH; i++) {
    const o = i * 4
    out[o] = bgRgb[0]; out[o + 1] = bgRgb[1]; out[o + 2] = bgRgb[2]; out[o + 3] = 255
  }
  const scale = Math.min(boxW / Math.max(1, img.width), boxH / Math.max(1, img.height))
  const dstW = Math.max(1, Math.min(boxW, Math.round(img.width * scale)))
  const dstH = Math.max(1, Math.min(boxH, Math.round(img.height * scale)))
  const offX = Math.floor((boxW - dstW) / 2)
  const offY = Math.floor((boxH - dstH) / 2)
  const src = img.data
  const sw = img.width
  const sh = img.height
  for (let y = 0; y < dstH; y++) {
    const fy = (y + 0.5) * sh / dstH - 0.5
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)))
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1))
    const ty = Math.max(0, Math.min(1, fy - y0))
    for (let x = 0; x < dstW; x++) {
      const fx = (x + 0.5) * sw / dstW - 0.5
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)))
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1))
      const tx = Math.max(0, Math.min(1, fx - x0))
      const i00 = (y0 * sw + x0) * 4
      const i10 = (y0 * sw + x1) * 4
      const i01 = (y1 * sw + x0) * 4
      const i11 = (y1 * sw + x1) * 4
      const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty
      const d = ((offY + y) * boxW + (offX + x)) * 4
      out[d] = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11)
      out[d + 1] = Math.round(src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11)
      out[d + 2] = Math.round(src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11)
      out[d + 3] = 255
    }
  }
  return { width: boxW, height: boxH, data: out }
}

/**
 * Builds a 2-column side-by-side (`REFERENCE | RENDERED`) comparison sheet RGBA image.
 * Each pair is `{ name, refLabel, refImg, renderedImg }`.
 */
export function buildRefCompareRgba(pairs, { cellW = 640, cellH = 360, gap = 14, pad = 16, headerH = 28, border = 2 } = {}) {
  if (!Array.isArray(pairs) || !pairs.length) return null
  const tiles = []
  for (const pair of pairs) {
    tiles.push({
      label: `REF ${pair.name}`,
      img: fitImageIntoBoxRgba(pair.refImg, cellW, cellH),
    })
    tiles.push({
      label: `RENDER ${pair.name}`,
      img: fitImageIntoBoxRgba(pair.renderedImg, cellW, cellH),
    })
  }
  return buildContactSheetRgba(tiles, { cols: 2, gap, pad, headerH, border })
}

/**
 * Reads `<refsDir>/manifest.json`, pairs matched rendered full shots and 4x focal crops against
 * their reference photos, and writes `<cropsDir>/ref-compare.png`.
 */
export function generateRefCompareFromDir(refsDir, outDir, cropsDir = join(outDir, 'crops')) {
  const absRefs = resolve(refsDir)
  const manifestPath = join(absRefs, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Reference manifest not found: ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const refs = manifest?.refs
  if (!refs || typeof refs !== 'object') {
    throw new Error(`Invalid reference manifest (missing refs map): ${manifestPath}`)
  }
  const pairs = []
  const matched = []
  for (const [name, entry] of Object.entries(refs)) {
    const relRef = typeof entry === 'string' ? entry : entry?.primary
    if (!relRef) continue
    const refPath = resolve(absRefs, relRef)
    if (!existsSync(refPath)) continue
    // Prefer 4x focal crop if it exists, otherwise match full rendered shot PNG.
    const cropCandidate = join(cropsDir, `${name}.png`)
    const shotCandidate = join(outDir, `${name}.png`)
    const renderedPath = existsSync(cropCandidate) ? cropCandidate : existsSync(shotCandidate) ? shotCandidate : null
    if (!renderedPath) continue
    const refImg = decodeImageFileRgba(refPath)
    const renderedImg = readPng(readFileSync(renderedPath))
    pairs.push({ name, refLabel: relRef, refImg, renderedImg })
    matched.push({ name, ref: refPath, rendered: renderedPath })
  }
  if (!pairs.length) return { path: null, pairs: [] }
  const sheet = buildRefCompareRgba(pairs)
  if (!sheet) return { path: null, pairs: [] }
  mkdirSync(cropsDir, { recursive: true })
  const outPath = join(cropsDir, 'ref-compare.png')
  writeFileSync(outPath, writePng(sheet.width, sheet.height, sheet.data))
  return { path: outPath, width: sheet.width, height: sheet.height, pairs: matched }
}

/**
 * Computes MAE, RMSE, changed-pixel %, changed bbox, and a side-by-side 3-panel
 * `before | after | 4x-amplified-diff` PNG buffer when two images differ.
 */
export function compareAndBuildDiffPng(beforeImg, afterImg, { threshold = 2, amplify = 4 } = {}) {
  if (beforeImg.width !== afterImg.width || beforeImg.height !== afterImg.height) {
    throw new Error(`Diff image dimensions differ: baseline ${beforeImg.width}x${beforeImg.height} vs after ${afterImg.width}x${afterImg.height}`)
  }
  const w = afterImg.width
  const h = afterImg.height
  const total = w * h
  let sumAbs = 0
  let sumSq = 0
  let changedPixels = 0
  let minX = w, minY = h, maxX = -1, maxY = -1

  const gap = 2
  const outW = w * 3 + gap * 2
  const out = new Uint8Array(outW * h * 4)
  // Fill dark divider strips.
  for (let y = 0; y < h; y++) {
    for (const gx of [w, w + 1, w * 2 + gap, w * 2 + gap + 1]) {
      const o = (y * outW + gx) * 4
      out[o] = 24; out[o + 1] = 28; out[o + 2] = 36; out[o + 3] = 255
    }
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const br = beforeImg.data[i], bg = beforeImg.data[i + 1], bb = beforeImg.data[i + 2]
      const ar = afterImg.data[i], ag = afterImg.data[i + 1], ab = afterImg.data[i + 2]
      const dr = Math.abs(ar - br)
      const dg = Math.abs(ag - bg)
      const db = Math.abs(ab - bb)
      sumAbs += dr + dg + db
      sumSq += dr * dr + dg * dg + db * db
      if (Math.max(dr, dg, db) > threshold) {
        changedPixels++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      // Panel 1: before
      const o1 = (y * outW + x) * 4
      out[o1] = br; out[o1 + 1] = bg; out[o1 + 2] = bb; out[o1 + 3] = 255
      // Panel 2: after
      const o2 = (y * outW + w + gap + x) * 4
      out[o2] = ar; out[o2 + 1] = ag; out[o2 + 2] = ab; out[o2 + 3] = 255
      // Panel 3: 4x amplified RGB diff
      const o3 = (y * outW + (w + gap) * 2 + x) * 4
      out[o3] = Math.min(255, dr * amplify)
      out[o3 + 1] = Math.min(255, dg * amplify)
      out[o3 + 2] = Math.min(255, db * amplify)
      out[o3 + 3] = 255
    }
  }

  const mae = Number((sumAbs / Math.max(1, total * 3)).toFixed(4))
  const rmse = Number(Math.sqrt(sumSq / Math.max(1, total * 3)).toFixed(4))
  const changedPct = Number(((changedPixels / Math.max(1, total)) * 100).toFixed(3))
  const changedBbox = maxX >= minX && maxY >= minY ? [minX, minY, maxX, maxY] : null
  const diffPng = changedPixels > 0 || mae > 0 ? writePng(outW, h, out) : null
  return { mae, rmse, changedPixels, totalPixels: total, changedPct, changedBbox, diffPng }
}

/** Parses a JSON string or `@path/to/file.json` argument. */
export function loadJsonArg(raw) {
  const str = String(raw ?? '').trim()
  if (!str) throw new Error('expected JSON string or @file path')
  if (str.startsWith('@')) {
    const file = resolve(str.slice(1))
    if (!existsSync(file)) throw new Error(`JSON file not found: ${file}`)
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  return JSON.parse(str)
}

const PAGE_SOURCE_EXTS = ['.ts', '.mjs', '.js', '.wasm', '.html', '.css']

/** Returns newest mtime (ms) of any page source (`.ts`, `.mjs`, `.js`, `.wasm`, `.html`, `.css`) under `engine/page/`. */
export function latestPageSourceMtimeMs(pageDir = join(ENGINE_ROOT, 'page')) {
  let newest = 0
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(p)
      } else if (ent.isFile() && PAGE_SOURCE_EXTS.some((ext) => ent.name.endsWith(ext))) {
        try {
          const m = statSync(p).mtimeMs
          if (m > newest) newest = m
        } catch { /* ignore transient file */ }
      }
    }
  }
  walk(pageDir)
  return Math.floor(newest)
}

/** Returns newest mtime (ms) of the daemon's own code: `engine/serve.mjs`, every `engine/sf/*.mjs` (the workbench
 * and the bake it runs in-process: hero-atlas, bake-mesh and the rest) and every car's `engine/sf/cars/*.mjs`. A daemon started before the newest of these
 * holds stale handlers or bakes with stale code and must restart; a page reload cannot refresh it. */
export function latestDaemonSourceMtimeMs(engineDir = ENGINE_ROOT) {
  let newest = 0
  const files = [join(engineDir, 'serve.mjs'), join(engineDir, 'http-util.mjs')]
  const serveDir = join(engineDir, 'serve')
  if (existsSync(serveDir)) {
    try {
      for (const name of readdirSync(serveDir)) if (name.endsWith('.mjs')) files.push(join(serveDir, name))
    } catch { /* missing, or not a directory */ }
  }
  const sfDir = join(engineDir, 'sf')
  if (existsSync(sfDir)) {
    // Each car's cut spec (sf/cars/*.mjs) is bake code too.
    for (const dir of [sfDir, join(sfDir, 'cars')]) {
      let names = []
      try { names = readdirSync(dir) } catch { continue /* missing, or not a directory */ }
      for (const name of names) if (name.endsWith('.mjs')) files.push(join(dir, name))
    }
  }
  for (const p of files) {
    try {
      const m = statSync(p).mtimeMs
      if (m > newest) newest = m
    } catch { /* missing or transient file */ }
  }
  return Math.floor(newest)
}

/** Computes Rec. 709 pixel luma stats (`min`, `max`, `mean`, `pctAbove5`) for a decoded RGBA image or PNG buffer. */
export function computeImageLumaStats(imgOrPng) {
  const img = Buffer.isBuffer(imgOrPng) || imgOrPng instanceof Uint8Array
    ? readPng(imgOrPng)
    : imgOrPng
  if (!img || !img.data || !(img.width > 0) || !(img.height > 0)) {
    throw new Error('computeImageLumaStats requires a non-empty decoded RGBA image or PNG buffer')
  }
  const total = img.width * img.height
  let min = 255
  let max = 0
  let sum = 0
  let above5 = 0
  const data = img.data
  for (let i = 0; i < total; i++) {
    const o = i * 4
    const l = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]
    if (l < min) min = l
    if (l > max) max = l
    sum += l
    if (l > 5) above5++
  }
  return {
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    mean: Number((sum / total).toFixed(2)),
    pctAbove5: Number(((above5 / total) * 100).toFixed(2)),
  }
}

/**
 * Guards every captured workbench PNG against blank or degenerate flat frames (`max <= 4` or `max - min <= 2`).
 * Throws loudly with shot name and pixel luma stats unless `allowBlank` is explicitly true.
 */
export function assertNonBlankFrame(imgOrPng, { shotName = 'shot', allowBlank = false } = {}) {
  const luma = computeImageLumaStats(imgOrPng)
  if (!allowBlank && (luma.max <= 4 || luma.max - luma.min <= 2)) {
    const reason = luma.max <= 4
      ? `max luma ${luma.max} <= 4 (blank/black frame)`
      : `luma range ${(luma.max - luma.min).toFixed(2)} <= 2 (flat/degenerate frame)`
    const payload = {
      ok: false,
      shot: shotName,
      reason,
      luma,
    }
    const err = new Error(
      `Workbench blank-frame guard failed for "${shotName}": ${reason} `
      + `(min=${luma.min}, max=${luma.max}, mean=${luma.mean}, pctAbove5=${luma.pctAbove5}%)`,
    )
    err.luma = luma
    err.payload = payload
    throw err
  }
  return luma
}

/** Validates a `game-hub` `assert` response and throws loudly with full JSON diagnostics on any browser/HTTP/WebGPU error. */
export function assertZeroSessionErrors(assertRes, context = 'workbench') {
  const diag = assertRes?.diagnostics ?? null
  let failures = Array.isArray(assertRes?.failures) ? [...assertRes.failures] : []
  // The dev server does not serve the kit (production does): a page module's optional kit import (podium-ui.ts,
  // garage-ui.ts, realm-ui.ts, ...; each catches it) 404s there. When every console and HTTP error is one of those
  // and nothing else went wrong, it is not a fault of the capture (#584). Any other error still fails it.
  const recentConsole = diag?.recent?.consoleErrors ?? [], recentHttp = diag?.recent?.httpErrors ?? []
  const kitMiss = (e) => { try { return new URL(e.url).pathname.startsWith('/kit/') } catch { return false } }
  const kitOnly = Boolean(diag && !(diag.pageErrors > 0) && recentConsole.length + recentHttp.length > 0
    && (diag.consoleErrors ?? 0) === recentConsole.length && (diag.httpErrors ?? 0) === recentHttp.length
    && recentConsole.every(kitMiss) && recentHttp.every(kitMiss))
  if (kitOnly) {
    failures = failures.filter((f) => !/console error|failed request/i.test(f))
    diag.consoleErrors = 0
    diag.httpErrors = 0
  }
  if (diag) {
    if ((diag.pageErrors ?? 0) > 0 && !failures.some((f) => /page error/i.test(f))) {
      failures.push(`pageErrors=${diag.pageErrors}: ${(diag.recent?.pageErrors ?? []).map((e) => e.message).join(' | ')}`)
    }
    if ((diag.consoleErrors ?? 0) > 0 && !failures.some((f) => /console error/i.test(f))) {
      failures.push(`consoleErrors=${diag.consoleErrors}: ${(diag.recent?.consoleErrors ?? []).map((e) => e.text).join(' | ')}`)
    }
    if ((diag.httpErrors ?? 0) > 0 && !failures.some((f) => /failed request|http/i.test(f))) {
      failures.push(`httpErrors=${diag.httpErrors}: ${(diag.recent?.httpErrors ?? []).map((e) => `${e.status} ${e.url}`).join(' | ')}`)
    }
  }
  const passed = (assertRes?.passed !== false || kitOnly) && failures.length === 0
  if (!passed) {
    const payload = {
      ok: false,
      context,
      failures,
      diagnostics: diag,
      gpuFaults: assertRes?.status?.gpuFaults ?? undefined,
    }
    const err = new Error(`Workbench error check failed (${context}): ${failures.join(' ; ')}\n${JSON.stringify(payload, null, 2)}`)
    err.payload = payload
    throw err
  }
  return {
    ok: true,
    consoleErrors: diag?.consoleErrors ?? 0,
    pageErrors: diag?.pageErrors ?? 0,
    httpErrors: diag?.httpErrors ?? 0,
    gpuFaults: assertRes?.status?.gpuFaults?.length ?? 0,
    criticalAnomalies: assertRes?.status?.anomalies?.criticalCount ?? 0,
  }
}

let { args, cmd, positionals, flag, hasFlag, statePath } = parseWorkbenchArgs()

function readDaemonState(path = statePath) {
  if (!existsSync(path)) {
    throw new Error(`Workbench daemon not running (missing ${path}). Start with: node engine/sf/workbench.mjs serve --detached`)
  }
  const st = JSON.parse(readFileSync(path, 'utf8'))
  try { process.kill(st.pid, 0) } catch { throw new Error(`Workbench daemon PID ${st.pid} is not running (${path})`) }
  return st
}

function writeDaemonState(st, path = statePath) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(st, null, 2), { mode: 0o600 })
}

/** A daemon's log: the worktree's default beside the default state file, else beside its own state file (a heavy-queue job's). */
const logBeside = (path) => (path === DEFAULT_STATE ? DEFAULT_LOG : path.replace(/(\.json)?$/, '.log'))
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
/**
 * The marker beside a daemon's state file while it starts: `{ pid, startedMs }`, written as it is spawned and removed
 * once its state file is written (or it ends). A daemon waits for a GPU turn before it writes its state, sometimes for
 * many minutes, and until #584 a `run` started meanwhile saw no daemon and started a second one, which waited behind
 * the first and timed out.
 */
export const startingPath = (path = statePath) => `${path}.starting`
/** The daemon still starting for state file `path`, or null; a marker its process outlived is removed. */
export function startingDaemon(path = statePath) {
  let marker = null
  try { marker = JSON.parse(readFileSync(startingPath(path), 'utf8')) } catch { return null }
  if (pidAlive(marker?.pid)) return marker
  rmSync(startingPath(path), { force: true })
  return null
}
const writeStarting = (pid, path = statePath) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(startingPath(path), JSON.stringify({ pid, startedMs: Date.now() }))
}
/** Removes the starting marker only while it is `pid`'s, so a later daemon's marker is never taken away. */
const clearStarting = (pid, path = statePath) => {
  try { if (JSON.parse(readFileSync(startingPath(path), 'utf8'))?.pid === pid) rmSync(startingPath(path), { force: true }) } catch { /* none */ }
}
/**
 * Stops a daemon that `startDetachedDaemon` spawned and that never came up: its whole process group (it was spawned
 * detached, so it leads one, and its serve.mjs is in it), by that process number, TERM then KILL.
 */
export async function stopStartedDaemon(pid, path = statePath, { graceMs = 3000 } = {}) {
  const signal = (sig) => { try { process.kill(-pid, sig) } catch { try { process.kill(pid, sig) } catch { /* gone */ } } }
  signal('SIGTERM')
  const until = Date.now() + graceMs
  while (Date.now() < until && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100))
  signal('SIGKILL')
  clearStarting(pid, path)
}

async function callJson(url, secret, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...(secret ? { 'X-Studio-Secret': secret } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* non-json */ }
  if (!res.ok || (parsed && parsed.ok === false)) {
    throw new Error(parsed?.error || `HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`)
  }
  return parsed
}

/**
 * One HTTP request with no client timeout at all (the server's bake is synchronous and can run 5-10 minutes; `fetch`
 * gives up on the headers after 300 s while the server keeps baking). Resolves `{ status, text }`; rejects only when
 * the connection itself fails.
 */
export function requestNoTimeout(url, { method = 'GET', body = null } = {}) {
  const payload = body === null ? null : Buffer.from(JSON.stringify(body))
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(url, {
      method,
      headers: { Connection: 'close', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', rejectReq)
    })
    req.on('error', rejectReq)
    req.setTimeout(0)
    if (payload) req.write(payload)
    req.end()
  })
}

const parseBakeReply = ({ status, text }, url) => {
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* non-json */ }
  if (status < 200 || status >= 300 || (parsed && parsed.ok === false)) throw new Error(parsed?.error || `HTTP ${status} from ${url}: ${text.slice(0, 300)}`)
  return parsed
}

/**
 * Asks the daemon for a bake and returns only when that bake has ended, so a `flock ~/.village/heavy.lock` around the
 * CLI holds the lock for the whole bake. If the connection drops mid-bake, it asks `/workbench/bake/last` (answered
 * only once the server's event loop is free again, that is, after the bake) for how the bake of `body.id` ended.
 */
export async function bakeThroughDaemon(serverUrl, body, { request = requestNoTimeout, log = (line) => console.error(line) } = {}) {
  const url = `${serverUrl}/workbench/bake`
  const sent = Date.now()
  let reply
  try {
    reply = await request(url, { method: 'POST', body })
  } catch (e) {
    log(`workbench bake: lost the connection (${e instanceof Error ? e.message : e}); waiting for the server's bake of "${body.id}" to end`)
    const lastUrl = `${serverUrl}/workbench/bake/last`
    for (;;) {
      const last = parseBakeReply(await request(lastUrl), lastUrl)?.bake
      if (last?.running) { await new Promise((r) => setTimeout(r, 2000)); continue }
      if (!last?.ended || last.id !== body.id || last.ended < sent) throw new Error(`the server reports no finished bake of "${body.id}" since this request (${JSON.stringify(last)})`)
      if (!last.ok) throw new Error(`the server's bake of "${body.id}" failed: ${last.error}`)
      return last.result
    }
  }
  return parseBakeReply(reply, url)
}

async function invokeTool(st, toolName, toolArgs = {}) {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access: toolName.endsWith('_pick') || toolName.endsWith('_status') ? 'observe' : 'act',
    op: 'extensionTool',
    // Changing environments, staging shots, or loading assets remakes sectors/reloads before the tool completes.
    ...(toolName.endsWith('_env') || toolName.endsWith('_action') || toolName.endsWith('_load') || toolName.endsWith('_stage_shot') ? { timeoutMs: 90_000 } : {}),
    params: { name: toolName, args: toolArgs },
  })
  return res.result
}

async function invokeOp(st, op, params = {}, access = 'observe') {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access,
    op,
    params,
  })
  return res.result
}

async function checkSessionHealth(st, context = 'workbench') {
  const assertRes = await invokeOp(st, 'assert', {
    noGpuFaults: true,
    noCriticalAnomalies: true,
    noPageErrors: true,
    noConsoleErrors: true,
    noHttpErrors: true,
  }, 'observe')
  return assertZeroSessionErrors(assertRes, context)
}

function stageLocalAsset(st, fileOrUrl) {
  if (/^https?:\/\//.test(fileOrUrl) || (fileOrUrl.startsWith('/') && !existsSync(fileOrUrl))) {
    return { assetUrl: fileOrUrl, provenanceUrl: undefined }
  }
  const abs = resolve(fileOrUrl)
  if (!existsSync(abs)) throw new Error(`asset file not found: ${abs}`)
  const { heroMesh, heroSubMeshes, heroLod1, heroSurfaceMask } = JSON.parse(readFileSync(abs, 'utf8'))
  const sidecarOk = (d) => d && /^[\da-f]{64}$/.test(d.sha256) && d.url === `${d.sha256}.hms` && existsSync(join(dirname(abs), d.url))
  if (heroMesh !== undefined && !sidecarOk(heroMesh)) {
    throw new Error(`Invalid or missing heroMesh sidecar for ${abs}`)
  }
  if (heroLod1 !== undefined && !sidecarOk(heroLod1)) throw new Error(`Invalid or missing heroLod1 sidecar for ${abs}`)
  const maskOk = (d) => d && /^[\da-f]{64}$/.test(d.sha256) && d.url === `${d.sha256}.png` && existsSync(join(dirname(abs), d.url))
  if (heroSurfaceMask !== undefined && !maskOk(heroSurfaceMask)) throw new Error(`Invalid or missing heroSurfaceMask sidecar for ${abs}`)
  const subSidecars = (Array.isArray(heroSubMeshes) ? heroSubMeshes : []).map((sub) => sub?.descriptor)
  if (subSidecars.some((d) => !sidecarOk(d))) throw new Error(`Invalid or missing heroSubMeshes sidecar for ${abs}`)
  const wbDir = resolve(st.workbenchDir)
  mkdirSync(wbDir, { recursive: true })
  const rel = relative(wbDir, abs)
  let targetRel = rel
  if (rel.startsWith('..') || !rel || rel.startsWith('/')) {
    const file = basename(abs)
    const dst = join(wbDir, file)
    for (const d of [heroMesh, heroLod1, heroSurfaceMask, ...subSidecars]) if (d) copyFileSync(join(dirname(abs), d.url), join(wbDir, d.url))
    copyFileSync(abs, dst)
    const stemSrc = abs.replace(/\.json$/, '')
    const stemDst = dst.replace(/\.json$/, '')
    for (const ext of ['.prov.json', '.prov.bin']) {
      if (existsSync(stemSrc + ext)) copyFileSync(stemSrc + ext, stemDst + ext)
    }
    targetRel = file
  }
  const urlPath = `/workbench/asset/${targetRel.replace(/\\/g, '/')}?t=${Date.now()}`
  const stem = abs.replace(/\.json$/, '')
  const hasProv = existsSync(`${stem}.prov.json`) && existsSync(`${stem}.prov.bin`)
  return { assetUrl: urlPath, provenanceUrl: hasProv ? `/workbench/asset/${targetRel.replace(/\\/g, '/')}` : '' }
}

async function startDetachedDaemon({ workbenchDir = DEFAULT_ASSETS_DIR, viewport = '1280,720', idle = '3600', logPath = DEFAULT_LOG, targetStatePath = statePath } = {}) {
  mkdirSync(dirname(targetStatePath), { recursive: true })
  mkdirSync(dirname(logPath), { recursive: true })
  mkdirSync(workbenchDir, { recursive: true })
  if (existsSync(targetStatePath)) rmSync(targetStatePath, { force: true })
  const outFd = openSync(logPath, 'w')
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      'serve',
      '--workbench-dir', workbenchDir,
      '--viewport', String(viewport),
      '--idle', String(idle),
      '--state', targetStatePath,
    ],
    {
      cwd: WORKTREE_ROOT,
      detached: true,
      stdio: ['ignore', outFd, outFd],
    },
  )
  child.unref()
  writeStarting(child.pid, targetStatePath)
  // VW_WORKBENCH_START_MS: how long to wait for it (the heavy queue holds a GPU turn for it, so 90 s is plenty there).
  const waitMs = Number(process.env.VW_WORKBENCH_START_MS ?? 90_000)
  const deadline = Date.now() + waitMs
  // Stopped while it waits (a lane's shell timing out), it stops the daemon it spawned too.
  const onSignal = (sig) => { void stopStartedDaemon(child.pid, targetStatePath).finally(() => process.exit(sig === 'SIGINT' ? 130 : 143)) }
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)
  try {
    while (Date.now() < deadline && pidAlive(child.pid)) {
      if (existsSync(targetStatePath)) {
        try {
          const st = readDaemonState(targetStatePath)
          if (st.sessionId) return { ...st, logPath }
        } catch { /* still starting */ }
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
  }
  // Never leave it behind (#584): one given up on here went on waiting for a GPU turn, took it, and held it idle.
  const ended = !pidAlive(child.pid)
  await stopStartedDaemon(child.pid, targetStatePath)
  const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-800) : ''
  throw new Error(`${ended ? 'The detached workbench daemon ended before it came up' : `Timed out after ${Math.round(waitMs / 1000)} s waiting for the detached workbench daemon (pid ${child.pid}, stopped)`}; check ${logPath}. ` +
    `A daemon waits for one of the machine's GPU turns: capture through the heavy queue (node engine/heavy.mjs capture ...), which takes the turn first.\n${tail}`)
}

/**
 * Whether daemon `st` would bake with code older than this checkout's: its own modules (`daemonCodeStale`), or the page
 * modules and core Wasm the bake imports (sf/bake-mesh.mjs loads page/fine-core.ts, car-sculpt.ts and the rest), which
 * a page reload does not refresh in the daemon's process. `startedMs` is when the daemon began loading; a daemon from
 * before it was recorded counts as stale.
 */
export const daemonBakeStale = (st, engineDir = ENGINE_ROOT) =>
  daemonCodeStale(st, engineDir) || latestPageSourceMtimeMs(join(engineDir, 'page')) > Number(st?.startedMs ?? 0)

/**
 * Whether daemon `st` started before its own bake code last changed (serve.mjs, sf/*.mjs, sf/cars/*.mjs): it bakes
 * in-process with the modules it loaded, so it would bake the old code, a cut spec edit included.
 */
export const daemonCodeStale = (st, engineDir = ENGINE_ROOT) => latestDaemonSourceMtimeMs(engineDir) > Number(st?.daemonSourceMtime ?? 0)

async function ensureDaemonHealthy({ noReload = false, restoreOnReload = false } = {}) {
  let st = null
  let autoStarted = false
  let autoReloaded = false

  const refuseIfStarting = () => {
    const starting = startingDaemon(statePath)
    if (!starting) return
    throw new Error(`A workbench daemon (pid ${starting.pid}) for ${statePath} has been starting for ${Math.round((Date.now() - starting.startedMs) / 1000)} s ` +
      '(it waits for a GPU turn, then its page); a second one would only wait behind it. Wait for its state file, stop it ' +
      `(node engine/sf/workbench.mjs stop${statePath === DEFAULT_STATE ? '' : ` --state ${statePath}`}), or capture through the heavy queue (node engine/heavy.mjs capture ...).`)
  }
  if (!existsSync(statePath)) refuseIfStarting()

  if (existsSync(statePath)) {
    try {
      const cand = readDaemonState(statePath)
      const sameWorktree = !cand.worktreeRoot || resolve(cand.worktreeRoot) === WORKTREE_ROOT
      if (sameWorktree) {
        const status = await invokeTool(cand, 'game_ext_workbench_status', {})
        if (status) st = cand
      } else {
        // Stale daemon pointing to another worktree: stop cleanly.
        try { process.kill(cand.pid, 'SIGTERM') } catch { /* already gone */ }
        rmSync(statePath, { force: true })
      }
    } catch {
      try {
        const dead = JSON.parse(readFileSync(statePath, 'utf8'))
        if (dead?.pid) process.kill(dead.pid, 'SIGTERM')
      } catch { /* ignore */ }
      rmSync(statePath, { force: true })
    }
  }

  if (!st) {
    // Again here: a dead daemon's state file, just cleared, can sit beside a new daemon still starting.
    refuseIfStarting()
    st = await startDetachedDaemon({
      workbenchDir: resolve(flag('workbench-dir', DEFAULT_ASSETS_DIR)),
      viewport: flag('viewport', '1280,720'),
      idle: flag('idle', '3600'),
      logPath: resolve(flag('log', logBeside(statePath))),
      targetStatePath: statePath,
    })
    autoStarted = true
  }

  if (!autoStarted && !noReload && daemonCodeStale(st)) {
    // The daemon's own code (serve.mjs, workbench*.mjs) changed since it started: a page reload cannot
    // refresh its handlers, so restart it cleanly.
    await stopDaemonProcess(st)
    st = await startDetachedDaemon({
      workbenchDir: resolve(st.workbenchDir ?? flag('workbench-dir', DEFAULT_ASSETS_DIR)),
      viewport: st.viewport ?? flag('viewport', '1280,720'),
      idle: flag('idle', '3600'),
      logPath: resolve(flag('log', logBeside(statePath))),
      targetStatePath: statePath,
    })
    autoStarted = true
  }

  if (!autoStarted && !noReload) {
    const newestSrc = latestPageSourceMtimeMs()
    const lastReloadAt = Number(st.lastReloadAt ?? Date.parse(st.startedAt ?? '') ?? 0)
    if (newestSrc > lastReloadAt) {
      await cmdReload({ wait: true, restore: restoreOnReload, quiet: true })
      st = readDaemonState(statePath)
      autoReloaded = true
    }
  }

  return { st, autoStarted, autoReloaded }
}

async function cmdServe() {
  if (hasFlag('detached')) {
    const logPath = resolve(flag('log', logBeside(statePath)))
    const workbenchDir = resolve(flag('workbench-dir', DEFAULT_ASSETS_DIR))
    const st = await startDetachedDaemon({
      workbenchDir,
      viewport: flag('viewport', '1280,720'),
      idle: flag('idle', '1800'),
      logPath,
      targetStatePath: statePath,
    })
    console.log(JSON.stringify({ ok: true, ...st }, null, 2))
    return st
  }

  const port = Number(flag('port', '0'))
  // Snapshot the daemon's own source mtime as it loads, so ensureDaemonHealthy can tell a stale daemon, and when it
  // began loading, so a bake can tell page modules changed since (daemonBakeStale).
  const startedMs = Date.now()
  const daemonSourceMtime = latestDaemonSourceMtimeMs()
  writeStarting(process.pid, statePath)
  process.once('exit', () => clearStarting(process.pid, statePath))
  const workbenchDir = resolve(flag('workbench-dir', DEFAULT_ASSETS_DIR))
  const idleSec = Math.max(30, Number(flag('idle', '1800')))
  const vpRaw = flag('viewport', '1280,720').split(',').map(Number)
  const viewport = vpRaw.length === 2 && vpRaw.every((n) => n > 0) ? vpRaw : [1280, 720]
  mkdirSync(workbenchDir, { recursive: true })

  const srv = await new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, ['serve.mjs', '--port', String(port), '--workbench', '--workbench-dir', workbenchDir], {
      cwd: ENGINE_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let done = false
    const timer = setTimeout(() => {
      if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error(`serve.mjs timed out: ${out.slice(0, 250)}`)) }
    }, 15_000)
    const onData = (chunk) => {
      out += chunk.toString('utf8')
      const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && !done) {
        done = true
        clearTimeout(timer)
        resolveStart({ url: m[1], process: child })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      if (!done) { done = true; clearTimeout(timer); rejectStart(new Error(`serve.mjs exited ${code}: ${out.slice(0, 300)}`)) }
    })
  })

  const { createStudioBridge } = await import(join(ENGINE_ROOT, 'studio', 'bridge.mjs'))
  const bridge = await createStudioBridge({
    port: 0,
    gameUrl: srv.url,
    writeRuntimeState: false,
    autoConnectT3: false,
    say: (m) => console.log(`[workbench] ${m}`),
  })

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try { if (existsSync(statePath)) rmSync(statePath, { force: true }) } catch { /* ignore */ }
    clearStarting(process.pid, statePath)
    await bridge.close().catch(() => {})
    if (srv.process.exitCode === null) srv.process.kill('SIGTERM')
    setTimeout(() => process.exit(0), 250).unref?.()
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())

  const session = await bridge.hub.spawnHeadless({
    agentId: 'workbench-cli',
    realm: 'workbench',
    url: `${srv.url}/city?seat=1&scale=1`,
    device: 'desktop',
    viewport,
    timeoutMs: 60_000,
  })

  const nowMs = Date.now()
  const state = {
    version: 2,
    pid: process.pid,
    serverPid: srv.process.pid,
    worktreeRoot: WORKTREE_ROOT,
    serverUrl: srv.url,
    studioUrl: bridge.url,
    secret: bridge.secret,
    sessionId: session.sessionId,
    workbenchDir,
    viewport,
    startedAt: new Date(nowMs).toISOString(),
    lastReloadAt: nowMs,
    daemonSourceMtime,
    startedMs,
  }
  writeDaemonState(state, statePath)
  clearStarting(process.pid, statePath)
  console.log(JSON.stringify({ ok: true, ...state }, null, 2))

  const idleTimer = setTimeout(() => {
    console.log(`[workbench] idle limit (${idleSec}s) reached, stopping`)
    void shutdown()
  }, idleSec * 1000)
  idleTimer.unref?.()
}

async function stopDaemonProcess(st) {
  try { process.kill(st.pid, 'SIGTERM') } catch { /* already gone */ }
  const until = Date.now() + 4000
  while (Date.now() < until) {
    try { process.kill(st.pid, 0) } catch { break }
    await new Promise((r) => setTimeout(r, 100))
  }
  // A daemon still up after its SIGTERM wait would be orphaned once its state file goes, holding a GPU turn idle
  // (#584: a foreground `serve` outlived it): kill it and its server outright.
  for (const pid of [st.pid, st.serverPid]) {
    try { process.kill(pid, 0); process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
  rmSync(statePath, { force: true })
}

async function cmdStop() {
  if (!existsSync(statePath)) {
    const starting = startingDaemon(statePath)
    if (!starting) { console.log('workbench daemon not running'); return }
    // Still waiting for its GPU turn or page: stopped by its own process number (and its group, if it leads one).
    await stopStartedDaemon(starting.pid, statePath)
    console.log(JSON.stringify({ ok: true, stoppedPid: starting.pid, starting: true }))
    return
  }
  const st = JSON.parse(readFileSync(statePath, 'utf8'))
  await stopDaemonProcess(st)
  console.log(JSON.stringify({ ok: true, stoppedPid: st.pid }))
}

/**
 * Oldest Node the bake runs on. The hero modules call `Math.f16round` (Node 24+); on Colab's Node 22 the bake
 * crashed minutes in, inside hero-cabin.mjs (#584), so `bake` refuses up front and names the version.
 */
export const BAKE_NODE_MAJOR = 24
/** Why this Node cannot bake, or null when it can. */
export function bakeNodeProblem(version = process.versions.node, f16round = Math.f16round) {
  if (Number(String(version).split('.')[0]) >= BAKE_NODE_MAJOR && typeof f16round === 'function') return null
  return `workbench bake needs Node ${BAKE_NODE_MAJOR} or newer (it uses Math.f16round); this is Node ${version}. Install Node ${BAKE_NODE_MAJOR}+ and run it again.`
}

async function cmdBake(opts = {}) {
  const nodeProblem = bakeNodeProblem()
  if (nodeProblem) throw new Error(nodeProblem)
  const glb = resolve(opts.glb ?? positionals[1] ?? '')
  const id = String(opts.id ?? flag('id', '')).trim()
  if (!glb || !id) throw new Error('bake requires <glb> --id <id>')
  const maskDir = opts.masks ?? flag('masks')
  const exportMasksDir = opts.exportMasks ?? flag('export-masks')
  const heroOnly = Boolean(opts.heroOnly ?? hasFlag('hero-only'))
  const body = {
    glb,
    id,
    ...(opts.type ?? flag('type') ? { type: opts.type ?? flag('type') } : {}),
    ...(maskDir ? { maskDir: resolve(maskDir) } : {}),
    ...(exportMasksDir ? { exportMasksDir: resolve(exportMasksDir) } : {}),
    ...(heroOnly ? { heroOnly: true } : {}),
    cache: opts.cache ?? !hasFlag('no-cache'),
    provenance: opts.provenance ?? !hasFlag('no-provenance'),
    ...(opts.targetLen !== undefined || flag('target-len') !== undefined ? { targetLen: Number(opts.targetLen ?? flag('target-len')) } : {}),
    ...(opts.paintHex ?? flag('paint') ? { paintHex: opts.paintHex ?? flag('paint') } : {}),
    ...(opts.style ?? flag('style') ? { style: opts.style ?? flag('style') } : {}),
    ...(opts.outDir ? { outDir: resolve(opts.outDir) } : {}),
  }

  // --offline: bake in this process whatever daemon runs (the heavy queue's bakes all do: a fresh process has this
  // checkout's code, and a daemon once failed a QEM reduction on its third bake that baked fine on its own).
  const offline = Boolean(opts.offline ?? hasFlag('offline'))
  let running = null
  if (!offline) try { running = readDaemonState() } catch { /* offline bake fallback */ }
  // A daemon started before a cut spec, bake module, page module or the core Wasm changed would bake the old code: on
  // 2026-12-05 (#584) one started before `paintFairing` was set rebaked the Furia without it. Stop it and bake here.
  if (running && daemonBakeStale(running)) {
    await stopDaemonProcess(running)
    running = null
  }
  if (running) {
    const swap = opts.swap ?? hasFlag('swap')
    if (swap) {
      const res = await invokeTool(running, 'game_ext_workbench_bake', body)
      if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
      return res
    }
    // Waits for the server's bake to end however long it takes (a `flock` around this command holds until then).
    const res = await bakeThroughDaemon(running.serverUrl, body)
    if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
    return res
  }

  const outDir = resolve(opts.outDir ?? flag('out-dir', DEFAULT_ASSETS_DIR))
  const { bakeGlbToCar, writeBakedCar, writeProvenance } = await import(join(here, 'bake-mesh.mjs'))
  const hero = heroBakeOptions(id)
  const baked = bakeGlbToCar({
    glbPath: glb,
    id,
    name: id,
    long: 184,
    ...(hero ?? {}),
    kind: 'car',
    ...(body.targetLen !== undefined ? { long: body.targetLen } : {}),
    ...(body.style ? { cabin: body.style } : {}),
    ...(body.maskDir ? { maskDir: body.maskDir } : {}),
    ...(body.exportMasksDir ? { exportMasksDir: body.exportMasksDir } : {}),
    heroOnly,
    outDir,
    cache: body.cache,
    provenance: body.provenance,
  })
  writeBakedCar(outDir, id, baked.record, { heroBytes: baked.heroBytes, heroSubMeshes: baked.heroSubMeshes ?? null, heroLod1Bytes: baked.heroLod1Bytes ?? null, heroSurfaceMaskBytes: baked.heroSurfaceMaskBytes ?? null })
  const prov = baked.provenance && body.provenance ? writeProvenance(join(outDir, id), baked.provenance) : null
  const out = { ok: true, id, outDir, jsonPath: join(outDir, `${id}.json`), prov, stats: baked.stats }
  if (!opts.quiet) console.log(JSON.stringify(out, null, 2))
  return out
}

/** Minimal vehicle core record derived from an HSK1 `.bin` header so the workbench stages its dimensions and presets. */
function encodeUniformRuns(cellCount) {
  const bytes = []
  let v = cellCount >>> 0
  do {
    let b = v & 127
    v >>>= 7
    if (v) b |= 128
    bytes.push(b)
  } while (v)
  bytes.push(0)
  return Buffer.from(bytes).toString('base64')
}

export function buildHuskStageCore(binPath, id = 'husk') {
  const { header } = readContainer(readFileSync(binPath), HUSK_MAGIC)
  const body = Array.isArray(header.bindings?.body) && header.bindings.body.length === 3 ? header.bindings.body.map(Number) : null
  const len = body ? body[0] : Math.max(16, Math.round(Number(header.lengthMm || 4600) / 100))
  const tall = body ? body[1] : Math.max(8, Math.round(len * 0.34))
  const wide = body ? body[2] : Math.max(8, Math.round(len * 0.42))
  const wheels = Array.isArray(header.wheels) ? header.wheels : []
  const feet = wheels.length === 4
    ? wheels.map((w) => {
      const c = w.centre ?? w.center ?? [0, 0, 0]
      return { at: [len / 2 + c[0] * 0.25, 3, wide / 2 + c[2] * 0.25], reach: 6, steers: w.axle === 'front', drives: w.axle !== 'front' }
    })
    : [
      { at: [len * 0.2, 3, 2], reach: 6, steers: false, drives: true },
      { at: [len * 0.2, 3, wide - 2], reach: 6, steers: false, drives: true },
      { at: [len * 0.8, 3, 2], reach: 6, steers: true, drives: false },
      { at: [len * 0.8, 3, wide - 2], reach: 6, steers: true, drives: false },
    ]
  return {
    name: id,
    controls: 'drive',
    size: [len, tall, wide],
    motor: { front: 0, grip: 1.3, power: 110, top: 480, steer: 0.56, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 420, feet },
    seats: [[len * 0.5, tall * 0.4, wide * 0.32]],
    eye: [len * 0.5, tall * 0.72, wide * 0.32],
    body: { palette: [0], runs: encodeUniformRuns(len * tall * wide) },
  }
}

async function cmdLoad(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const target = opts.file ?? opts.url ?? positionals[1]
  if (!target) throw new Error('load requires <fileOrUrl>')
  const id = opts.id ?? flag('id')
  const isHusk = extname(target.split('?')[0]).toLowerCase() === '.bin' || Boolean(opts.husk ?? hasFlag('husk'))
  if (isHusk) {
    const absBin = resolve(target)
    if (!existsSync(absBin)) throw new Error(`husk pack not found: ${absBin}`)
    const huskName = String(id || basename(absBin, '.bin').replace(/\.phone$/i, '')).replace(/[^a-z0-9_-]/gi, '-')
    const wbDir = resolve(st.workbenchDir)
    mkdirSync(join(wbDir, 'husk'), { recursive: true })
    copyFileSync(absBin, join(wbDir, 'husk', `${huskName}.bin`))
    const explicitCore = opts.core ?? flag('core')
    const sideCore = [explicitCore, join(dirname(absBin), `${huskName}.json`), join(dirname(absBin), 'car-core.json')]
      .filter(Boolean).find((p) => existsSync(p))
    const coreDest = join(wbDir, `${huskName}.json`)
    if (sideCore) copyFileSync(resolve(sideCore), coreDest)
    else writeFileSync(coreDest, JSON.stringify(buildHuskStageCore(absBin, huskName)))
    const wheelId = (() => {
      try {
        const coreJson = JSON.parse(readFileSync(coreDest, 'utf8'))
        if (coreJson?.motor?.wheels?.wheelId) return String(coreJson.motor.wheels.wheelId)
      } catch { /* ignore invalid core json */ }
      try {
        const { header } = readContainer(readFileSync(absBin), HUSK_MAGIC)
        if (header?.wheelId) return String(header.wheelId)
      } catch { /* ignore unreadable header */ }
      return null
    })()
    const explicitWheel = opts.wheel ?? flag('wheel')
    const wheelSrc = [
      explicitWheel,
      wheelId ? join(dirname(absBin), `${wheelId}.wheel.bin`) : null,
      wheelId ? join(dirname(absBin), 'wheels', `${wheelId}.bin`) : null,
      wheelId ? join(dirname(absBin), '..', 'wheels', `${wheelId}.bin`) : null,
    ].filter(Boolean).find((p) => existsSync(p))
    if (wheelSrc && wheelId) {
      mkdirSync(join(wbDir, 'wheels'), { recursive: true })
      copyFileSync(resolve(wheelSrc), join(wbDir, 'wheels', `${wheelId}.bin`))
    }
    const out = await invokeTool(st, 'game_ext_workbench_load', {
      url: `/workbench/asset/${huskName}.json?t=${Date.now()}`,
      type: 'vehicle',
      id: huskName,
      hotSwap: false,
    })
    await invokeTool(st, 'game_ext_workbench_action', { action: 'setHuskDisplay', params: { on: true, name: huskName, reload: true } })
    const status = await invokeTool(st, 'game_ext_workbench_status', {})
    try {
      writeDaemonState({ ...st, lastLoad: { file: coreDest, type: 'vehicle', id: huskName, husk: huskName } })
    } catch { /* ignore state persistence failures */ }
    const res = { ...out, husk: huskName, asset: status?.asset ?? out?.asset }
    if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
    return res
  }
  const curStatus = await invokeTool(st, 'game_ext_workbench_status', {}).catch(() => null)
  if (curStatus?.asset?.renderer === 'husk') {
    await invokeTool(st, 'game_ext_workbench_action', { action: 'setHuskDisplay', params: { on: false } }).catch(() => null)
  }
  const staged = stageLocalAsset(st, target)
  const type = opts.type ?? flag('type')
  const variant = opts.variant ?? flag('variant')
  const provenanceUrl = opts.provenanceUrl ?? flag('provenance') ?? staged.provenanceUrl
  const out = await invokeTool(st, 'game_ext_workbench_load', {
    url: staged.assetUrl,
    ...(provenanceUrl !== undefined ? { provenanceUrl } : {}),
    ...(type ? { type } : {}),
    ...(id ? { id } : {}),
    ...(variant !== undefined ? { variant } : {}),
    hotSwap: opts.hotSwap !== false,
  })
  try {
    writeDaemonState({
      ...st,
      lastLoad: {
        file: target,
        ...(type ? { type } : {}),
        ...(id ? { id } : {}),
        ...(variant !== undefined ? { variant } : {}),
        ...(opts.provenanceUrl ?? flag('provenance') ? { provenanceUrl: opts.provenanceUrl ?? flag('provenance') } : {}),
      },
    })
  } catch { /* ignore state persistence failures */ }
  if (!opts.quiet) console.log(JSON.stringify(out, null, 2))
  return out
}

async function cmdReload(opts = {}) {
  const st = readDaemonState()
  const t0 = performance.now()
  const timeoutMs = Math.max(5_000, Number(opts.timeoutMs ?? flag('timeout', '45000')))
  const waitSettled = Boolean(opts.wait ?? hasFlag('wait'))
  const restore = Boolean(opts.restore ?? hasFlag('restore'))

  let prevStatus = null
  try { prevStatus = await invokeTool(st, 'game_ext_workbench_status', {}) } catch { /* page may be recovering */ }

  let currentHref = ''
  try {
    const hrefRes = await invokeOp(st, 'eval', { expression: 'location.href', awaitPromise: false }, 'observe')
    if (typeof hrefRes?.value === 'string') currentHref = hrefRes.value
  } catch { /* fallback to serverUrl */ }

  const nextUrl = buildReloadUrl(currentHref, st, Date.now())
  const epoch = `reload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  await invokeOp(st, 'eval', {
    expression: `(() => { globalThis.__vwWorkbenchReloadEpoch = ${JSON.stringify(epoch)}; setTimeout(() => { location.replace(${JSON.stringify(nextUrl)}); }, 10); return true; })()`,
    awaitPromise: false,
  }, 'act')

  const deadline = Date.now() + timeoutMs
  await new Promise((r) => setTimeout(r, 120))
  let status = null
  while (Date.now() < deadline) {
    try {
      const probe = await invokeOp(st, 'eval', {
        expression: '({ epoch: globalThis.__vwWorkbenchReloadEpoch ?? null, ready: Boolean(globalThis.__workbench || globalThis.engine?.workbench), readyState: document.readyState })',
        awaitPromise: false,
      }, 'observe')
      const val = probe?.value
      if (val && val.epoch !== epoch && val.ready) {
        status = await invokeTool(st, 'game_ext_workbench_status', {})
        if (status) break
      }
    } catch { /* navigating or reconnecting WebSocket */ }
    await new Promise((r) => setTimeout(r, 120))
  }
  if (!status) {
    throw new Error(`Timed out after ${timeoutMs} ms waiting for workbench page reload (session ${st.sessionId})`)
  }

  if (waitSettled) {
    await invokeOp(st, 'waitFor', { settled: true, timeoutMs: Math.max(2_000, deadline - Date.now()) }, 'observe').catch(() => null)
  }

  let restored = false
  if (restore) {
    if (prevStatus?.environment && prevStatus.environment !== status.environment) {
      await invokeTool(st, 'game_ext_workbench_env', { environment: prevStatus.environment }).catch(() => null)
    }
    if (prevStatus?.lighting?.preset) {
      await invokeTool(st, 'game_ext_workbench_lighting', { preset: prevStatus.lighting.preset }).catch(() => null)
    }
    if (st.lastLoad?.file) {
      const staged = stageLocalAsset(st, st.lastLoad.file)
      const reloadProv = st.lastLoad.provenanceUrl !== undefined ? st.lastLoad.provenanceUrl : staged.provenanceUrl
      const variant = st.lastLoad.husk
        ? undefined
        : (prevStatus?.asset?.variant !== undefined ? prevStatus.asset.variant : st.lastLoad.variant)
      const loadArgs = {
        url: staged.assetUrl,
        ...(reloadProv !== undefined ? { provenanceUrl: reloadProv } : {}),
        ...(st.lastLoad.type ? { type: st.lastLoad.type } : {}),
        ...(st.lastLoad.id ? { id: st.lastLoad.id } : {}),
        ...(variant !== undefined ? { variant } : {}),
        hotSwap: false,
      }
      await invokeTool(st, 'game_ext_workbench_load', loadArgs)
      if (st.lastLoad.husk) {
        await invokeTool(st, 'game_ext_workbench_action', {
          action: 'setHuskDisplay',
          params: { on: true, name: st.lastLoad.husk, reload: true },
        })
      }
      status = await invokeTool(st, 'game_ext_workbench_status', {})
      restored = true
    }
  }

  const nowMs = Date.now()
  try {
    writeDaemonState({ ...st, lastReloadAt: nowMs })
  } catch { /* ignore */ }

  const out = {
    ok: true,
    reloadedMs: Math.round(performance.now() - t0),
    sessionId: st.sessionId,
    waited: waitSettled,
    restored,
    previousAsset: prevStatus?.asset?.id ?? null,
    asset: status?.asset?.id ?? null,
    environment: status?.environment ?? null,
    debugView: status?.debugView ?? null,
    lastReloadAt: nowMs,
  }
  if (!opts.quiet) console.log(JSON.stringify(out, null, 2))
  return out
}

function resolveBaselinePng(baselineArg, shotFileName) {
  if (!baselineArg) return null
  const abs = resolve(baselineArg)
  if (!existsSync(abs)) throw new Error(`baseline path not found: ${abs}`)
  const st = statSync(abs)
  if (st.isFile()) return abs
  const cand = join(abs, shotFileName)
  return existsSync(cand) ? cand : null
}

/** Throws unless the staged asset wears the paint a shot asked for (`variant`, a name or an index): a later staging
 * step (an environment switch reloads the asset) must never silently repaint the car before the frame (#584). */
export function assertStagedVariant(asset, variant) {
  if (variant === undefined) return
  // A shot that names a paint the staged asset cannot show fails too: a car with no variants, or an index past them,
  // would otherwise be photographed in some other paint.
  if (!asset) throw new Error(`shot asked for variant ${JSON.stringify(variant)}, but the page reported no staged asset`)
  const variants = Array.isArray(asset.variants) ? asset.variants : []
  if (!variants.length) throw new Error(`shot asked for variant ${JSON.stringify(variant)}, but the staged asset has no paint variants`)
  const want = typeof variant === 'number' ? variant : variants.indexOf(String(variant))
  if (!Number.isInteger(want) || want < 0 || want >= variants.length) throw new Error(`unknown variant ${JSON.stringify(variant)} (asset has ${variants.join(', ')})`)
  if (asset.variant !== want) {
    throw new Error(`shot staged variant ${JSON.stringify(asset.variants[asset.variant] ?? asset.variant)}, asked for ${JSON.stringify(asset.variants[want])}`)
  }
}

async function stageShotWithFallback(st, stageArgs) {
  const keys = Object.keys(stageArgs)
  if (!keys.length) return null
  try {
    return await invokeTool(st, 'game_ext_workbench_stage_shot', stageArgs)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!/unknown.*tool|not found|unsupported|invalid.*tool/i.test(msg)) throw err
    // Graceful fallback for older pages without `game_ext_workbench_stage_shot`.
    if (stageArgs.variant !== undefined) {
      await invokeOp(st, 'eval', { expression: `engine.workbench.setVariant(${JSON.stringify(stageArgs.variant)})` }, 'act')
    }
    if (stageArgs.env) {
      const cur = await invokeTool(st, 'game_ext_workbench_status', {})
      if (cur?.environment !== stageArgs.env) {
        await invokeTool(st, 'game_ext_workbench_env', { environment: stageArgs.env })
      }
    }
    if (stageArgs.scenario) {
      await invokeTool(st, 'game_ext_workbench_action', { action: 'stageScenario', params: { scenario: stageArgs.scenario } })
    }
    if (stageArgs.light || stageArgs.rigYawDeg !== undefined || stageArgs.hour !== undefined) {
      await invokeTool(st, 'game_ext_workbench_lighting', {
        ...(stageArgs.light ? { preset: stageArgs.light } : {}),
        ...(stageArgs.rigYawDeg !== undefined ? { rigYawDeg: stageArgs.rigYawDeg } : {}),
        ...(stageArgs.hour !== undefined ? { hour: stageArgs.hour } : {}),
      })
    }
    if (stageArgs.preset || stageArgs.at || stageArgs.look || stageArgs.fov !== undefined) {
      await invokeTool(st, 'game_ext_workbench_camera', {
        ...(stageArgs.preset ? { preset: stageArgs.preset } : {}),
        ...(stageArgs.at ? { at: stageArgs.at } : {}),
        ...(stageArgs.look ? { look: stageArgs.look } : {}),
        ...(stageArgs.fov !== undefined ? { fov: stageArgs.fov } : {}),
      })
    }
    // What the page now stages, so the shot can check its paint as on the one-call path.
    return await invokeTool(st, 'game_ext_workbench_status', {})
  }
}

/** A shot's `paint`, `r,g,b` or `[r, g, b]` in linear 0..1, or null for none; anything else throws. */
export function parsePaint(raw) {
  if (raw === undefined || raw === null) return null
  const parts = Array.isArray(raw) ? raw : String(raw).split(',')
  // An empty or missing channel is no 0: `,,` and [null, null, null] are malformed, not black.
  const rgb = parts.map((v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN))
  if (rgb.length !== 3 || rgb.some((v) => !Number.isFinite(v) || v < 0 || v > 1)) throw new Error(`--paint must be r,g,b in linear 0..1 (got ${JSON.stringify(raw)})`)
  return rgb
}

/** A shot's `lamps`, `head,brake` or `[head, brake]` (head 0..2, brake 0..1.5), or null for none. */
export function parseLamps(raw) {
  if (raw === undefined || raw === null) return null
  const parts = Array.isArray(raw) ? raw : String(raw).split(',')
  if (parts.length < 1 || parts.length > 2) throw new Error(`--lamps must be head[,brake] (got ${JSON.stringify(raw)})`)
  const vals = parts.map((v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN))
  if (vals.some((v) => !Number.isFinite(v) || v < 0 || v > 4)) throw new Error(`--lamps values must be 0..4 (got ${JSON.stringify(raw)})`)
  return { head: vals[0], brake: vals[1] ?? 0 }
}

async function cmdShot(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const outFile = resolve(opts.out ?? positionals[1] ?? '')
  if (!outFile) throw new Error('shot requires <out.png>')
  const t0 = performance.now()
  const variant = opts.variant ?? flag('variant')
  const env = opts.env ?? flag('env')
  const scenario = opts.scenario ?? flag('scenario')
  const lightPreset = opts.light ?? flag('light')
  const rigYaw = opts.rigYawDeg ?? flag('rig-yaw')
  const hour = opts.hour ?? flag('hour')
  const fogVal = opts.fog ?? flag('fog')
  const rainVal = opts.rain ?? flag('rain')
  const SCENARIO_DEFAULT_PRESET = {
    'night-front': 'night-front',
    'night-braking': 'night-braking',
    'sliced-engine': 'engine-bay',
    'crashed-fl': 'close-front-left',
    wreck: 'wreck-front',
    'driver-seat': 'seat',
  }
  const preset = opts.preset ?? flag('preset') ?? (scenario && !opts.at && !flag('at') && !opts.look && !flag('look') ? SCENARIO_DEFAULT_PRESET[scenario] : undefined)
  const atRaw = opts.at ?? flag('at')
  const lookRaw = opts.look ?? flag('look')
  const fov = opts.fov ?? flag('fov')
  const stageArgs = {
    ...(variant !== undefined ? { variant } : {}),
    ...(env ? { env } : {}),
    ...(scenario ? { scenario } : {}),
    ...(lightPreset ? { light: lightPreset } : {}),
    ...(rigYaw !== undefined ? { rigYawDeg: Number(rigYaw) } : {}),
    ...(hour !== undefined ? { hour: Number(hour) } : {}),
    ...(fogVal !== undefined ? { fog: Number(fogVal) } : {}),
    ...(rainVal !== undefined ? { rain: Number(rainVal) } : {}),
    ...(preset ? { preset } : {}),
    ...(atRaw ? { at: Array.isArray(atRaw) ? atRaw : String(atRaw).split(',').map(Number) } : {}),
    ...(lookRaw ? { look: Array.isArray(lookRaw) ? lookRaw : String(lookRaw).split(',').map(Number) } : {}),
    ...(fov !== undefined ? { fov: Number(fov) } : {}),
  }
  // Env-probe cubemap face size (#584): rebuilt on the page, swapped in and warmed on the next frame.
  const probeSizeRaw = opts.probeSize ?? flag('probe-size')
  let envProbeSize = null
  if (probeSizeRaw !== undefined) {
    const n = Number(probeSizeRaw)
    if (![64, 128, 256].includes(n)) throw new Error(`--probe-size must be 64, 128 or 256 (got ${probeSizeRaw})`)
    const set = await invokeOp(st, 'eval', { expression: `engine.setEnvProbeSize(${n})`, awaitPromise: true }, 'act')
    if (set?.value !== n) throw new Error(`engine.setEnvProbeSize(${n}) returned ${JSON.stringify(set?.value)} (no env probe on this page?)`)
    envProbeSize = n
  }
  // Crash shape (#584): set on every shot, so a warm page never carries the last shot's mode into an A/B.
  const crashMode = String(opts.crashMode ?? flag('crash-mode') ?? 'field')
  if (crashMode !== 'field') throw new Error(`--crash-mode must be field (legacy 6-dent mode removed in #1147; got ${crashMode})`)
  const crashSet = await invokeOp(st, 'eval', { expression: `engine.setCrashMode(${JSON.stringify(crashMode)})` }, 'act')
  if (crashSet?.value !== crashMode) throw new Error(`engine.setCrashMode(${crashMode}) returned ${JSON.stringify(crashSet?.value)} (reload the page?)`)
  // The hero's per-pixel paint/trim mask (#584), likewise set on every shot: an A/B without it never sticks.
  const surfaceMask = Boolean(opts.surfaceMask ?? !hasFlag('no-surface-mask'))
  const maskSet = await invokeOp(st, 'eval', { expression: `engine.setSurfaceMask(${surfaceMask})` }, 'act')
  if (maskSet?.value !== surfaceMask) throw new Error(`engine.setSurfaceMask(${surfaceMask}) returned ${JSON.stringify(maskSet?.value)} (reload the page?)`)
  // The strobes (#584), pinned on every shot like the two above: the page draws this mask, never the clock's, so a
  // frame does not depend on when it was taken. A spec that names none pins them dark.
  const strobe = strobePhase(opts.strobe ?? flag('strobe'))
  const lampMask = strobeMask(strobe)
  const lampSet = await invokeOp(st, 'eval', { expression: `engine.setLampPhases(${lampMask})` }, 'act')
  if (lampSet?.value !== lampMask) throw new Error(`engine.setLampPhases(${lampMask}) returned ${JSON.stringify(lampSet?.value)} (reload the page?)`)
  const stagedStatus = await stageShotWithFallback(st, stageArgs)
  assertStagedVariant(stagedStatus?.asset, variant)
  // A paint colour over the staged variant (#938), linear RGB 0..1: the tint a Valet car spawns with. Set after the
  // variant (staging a variant writes the tint), and put back on every other shot of a hero, like the pins above.
  // `--paint` with no colour after it is a mistake, not a shot in the staged paint.
  if (opts.paint === undefined && hasFlag('paint') && flag('paint') === undefined) throw new Error('--paint needs r,g,b in linear 0..1')
  const paint = parsePaint(opts.paint ?? flag('paint'))
  if (opts.lamps === undefined && hasFlag('lamps') && flag('lamps') === undefined) throw new Error('--lamps needs head[,brake]')
  const lamps = parseLamps(opts.lamps ?? flag('lamps'))
  // A shot that stages nothing gets no status back: ask for it, so its hero's paint is put back all the same.
  const renderer = paint && lamps ? null : (stagedStatus ?? await invokeTool(st, 'game_ext_workbench_status', {}))?.asset?.renderer
  if (paint || renderer === 'hero-mesh' || renderer === 'husk') {
    const painted = await invokeTool(st, 'game_ext_workbench_action', { action: 'setPaint', params: paint ? { colour: paint, material: null } : { reset: true } })
    if (paint && !painted?.ok) throw new Error(`setPaint ${JSON.stringify(paint)} painted nothing: ${JSON.stringify(painted)}`)
  }
  if (lamps || renderer === 'husk') {
    await invokeTool(st, 'game_ext_workbench_action', { action: 'setLamps', params: lamps ?? { head: 0, brake: 0 } })
  }
  const mode = opts.debug ?? flag('debug', 'color')
  const capture = () => invokeOp(st, 'frame', { mode }, 'observe')
  const frame = await capture().catch(error => {
    // Retake a read-only frame if the bridge closed the transport mid-PNG.
    // The staging operations above may mutate the car and are never replayed.
    if (error?.cause?.code !== 'UND_ERR_SOCKET') throw error
    return capture()
  })
  const b64 = String(frame.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
  if (!b64) throw new Error('empty image from warm workbench session')

  let pngBuf = Buffer.from(b64, 'base64')
  let outSize = [frame.width, frame.height]
  const cropSpec = opts.crop ?? flag('crop')
  let cropRect = null
  const fullDecoded = readPng(pngBuf)
  let afterDecoded = fullDecoded
  if (cropSpec) {
    cropRect = parseCropRect(cropSpec, afterDecoded.width, afterDecoded.height)
    afterDecoded = cropRgbaImage(afterDecoded, cropRect)
    pngBuf = writePng(afterDecoded.width, afterDecoded.height, afterDecoded.data)
    outSize = [afterDecoded.width, afterDecoded.height]
  }

  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, pngBuf)

  const shotName = opts.shotName ?? opts.name ?? basename(outFile, extname(outFile))
  const allowBlank = Boolean(opts.allowBlank ?? hasFlag('allow-blank'))
  const luma = assertNonBlankFrame(afterDecoded, { shotName, allowBlank })

  const wantAutoCrops = Boolean(opts.crops ?? hasFlag('crops'))
  let roiTiles = []
  let cropsMap = null
  let contactSheetPath = null
  if (wantAutoCrops) {
    const cropsDir = resolve(opts.cropsDir ?? join(dirname(outFile), 'crops'))
    const assetId = opts.assetId ?? flag('id')
    if (!assetId) throw new Error(`--crops for "${shotName}" needs the hero it was taken of (--id <id>): crops are per car`)
    roiTiles = extractAndWriteShotRoiCrops(fullDecoded, assetId, shotName, cropsDir)
    // A car whose lamps draw no amber is warned about an amber headlamp crop (#584); the scorecard's lamp-amber gate
    // is the result, so the run goes on and writes it.
    for (const tile of roiTiles) {
      const share = amberGate(assetId, tile.roi, tile.img)
      if (amberOver(share)) console.error(`warning: hero "${assetId}" crop ${tile.roi} draws ${(share * 100).toFixed(2)}% amber; its lamps (sf/hero-vehicles.mjs) have no brow and white side lenses (the lamp-amber gate reports it)`)
    }
    if (roiTiles.length) {
      cropsMap = Object.fromEntries(roiTiles.map((t) => [t.roi, t.path]))
      if (!opts.deferContactSheet) {
        const sheet = buildContactSheetRgba(roiTiles)
        if (sheet) {
          contactSheetPath = join(cropsDir, 'contact-sheet.png')
          writeFileSync(contactSheetPath, writePng(sheet.width, sheet.height, sheet.data))
        }
      }
    }
  }

  const baselineArg = opts.baseline ?? flag('baseline')
  let diffInfo = null
  if (baselineArg) {
    const basePngPath = resolveBaselinePng(baselineArg, basename(outFile))
    if (basePngPath) {
      let baseImg = readPng(readFileSync(basePngPath))
      const afterImg = afterDecoded
      if (cropRect && baseImg.width === frame.width && baseImg.height === frame.height) {
        baseImg = cropRgbaImage(baseImg, cropRect)
      }
      const cmp = compareAndBuildDiffPng(baseImg, afterImg)
      let diffPath = null
      if (cmp.diffPng) {
        const ext = extname(outFile) || '.png'
        diffPath = `${outFile.slice(0, outFile.length - ext.length)}.diff.png`
        writeFileSync(diffPath, cmp.diffPng)
      }
      diffInfo = {
        baseline: basePngPath,
        mae: cmp.mae,
        rmse: cmp.rmse,
        changedPixels: cmp.changedPixels,
        changedPct: cmp.changedPct,
        changedBbox: cmp.changedBbox,
        diffPath,
      }
    }
  }

  // Prove the capture used the asked probe: the page's own stats, read after the frame.
  let envProbe = null
  if (envProbeSize) {
    envProbe = (await invokeOp(st, 'eval', { expression: 'engine.envProbe.stats()', awaitPromise: false }, 'observe'))?.value ?? null
    if (envProbe?.size !== envProbeSize || !envProbe?.warmed) throw new Error(`env probe is ${JSON.stringify(envProbe)} after asking for ${envProbeSize}`)
  }

  // The camera the frame was taken with and the screen it was taken on (#584): a shot depends on the car and its spec
  // alone, and this is what a run on another host is compared with (sf/pose-diff.mjs).
  const camera = (await invokeOp(st, 'eval', { expression: 'engine.shotCamera()', awaitPromise: false }, 'observe').catch(() => null))?.value ?? null
  // What the frame drew of the crash: the page's own record of its last grid.
  const crash = (await invokeOp(st, 'eval', { expression: 'engine.crash.status()', awaitPromise: false }, 'observe'))?.value ?? null
  const ms = Math.round(performance.now() - t0)
  const info = {
    ok: true,
    out: outFile,
    mode: frame.mode,
    crashMode,
    surfaceMask,
    strobe: { phase: strobe, mask: lampMask },
    ...(preset ? { preset } : {}),
    ...(variant !== undefined ? { variant: typeof variant === 'number' ? stagedStatus?.asset?.variants?.[variant] ?? variant : variant } : {}),
    ...(paint ? { paint } : {}),
    camera,
    ...(stagedStatus?.staged?.seatSettled !== undefined && stagedStatus.staged.seatSettled !== null ? { seatSettled: stagedStatus.staged.seatSettled } : {}),
    ...(typeof stagedStatus?.staged?.seatEyeDelta === 'number' ? { seatEyeDelta: stagedStatus.staged.seatEyeDelta } : {}),
    ...(crash?.impacts ? { crash } : {}),
    size: outSize,
    luma,
    ...(cropRect ? { crop: cropRect } : {}),
    ...(cropsMap ? { crops: cropsMap } : {}),
    ...(contactSheetPath ? { contactSheet: contactSheetPath } : {}),
    ...(diffInfo ? { diff: diffInfo } : {}),
    ...(envProbe ? { envProbe } : {}),
    ...(opts.returnRoiTiles ? { _roiTiles: roiTiles, _stagedAsset: stagedStatus?.asset ?? null } : {}),
    ms,
  }
  if (!opts.quiet) console.log(JSON.stringify(info))
  return info
}

async function cmdPick(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const boxRaw = opts.box ?? flag('box')
  let toolArgs
  if (boxRaw) {
    const coords = Array.isArray(boxRaw) ? boxRaw.map(Number) : String(boxRaw).split(',').map(Number)
    if (coords.length !== 4 || coords.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid --box "${boxRaw}". Expected u0,v0,u1,v1`)
    }
    const grid = Number(opts.grid ?? flag('grid', '5'))
    toolArgs = { box: coords, grid }
  } else {
    const u = Number(opts.u ?? positionals[1] ?? 0.5)
    const v = Number(opts.v ?? positionals[2] ?? 0.5)
    toolArgs = { u, v }
  }
  const res = await invokeTool(st, 'game_ext_workbench_pick', toolArgs)
  if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdKnobs(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const reset = Boolean(opts.reset ?? hasFlag('reset'))
  const getOnly = Boolean(opts.get ?? hasFlag('get'))
  let payload
  if (reset) {
    payload = { action: 'reset', reset: true }
  } else if (getOnly) {
    payload = { action: 'get' }
  } else if (opts.patch && typeof opts.patch === 'object') {
    payload = { action: 'patch', patch: opts.patch }
  } else {
    const raw = opts.raw ?? positionals[1]
    if (!raw) {
      payload = { action: 'get' }
    } else {
      const parsed = typeof raw === 'string' ? loadJsonArg(raw) : raw
      payload = { action: 'patch', patch: parsed }
    }
  }
  const res = await invokeTool(st, 'game_ext_workbench_knobs', payload)
  if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdSweep(opts = {}) {
  const knob = String(opts.knob ?? flag('knob', '')).trim()
  const valuesRaw = opts.values ?? flag('values', '')
  const shotName = String(opts.shot ?? flag('shot', 'podium-white-3q')).trim()
  const outDir = resolve(opts.out ?? flag('out', join(DEFAULT_RENDERS_DIR, `sweep-${knob || 'knob'}-${Date.now()}`)))
  const cropSpec = opts.crop ?? flag('crop')
  if (!knob) throw new Error('sweep requires --knob <name>')
  const values = (Array.isArray(valuesRaw) ? valuesRaw : String(valuesRaw).split(','))
    .map((s) => Number(String(s).trim()))
    .filter((n) => Number.isFinite(n))
  if (!values.length) throw new Error('sweep requires --values v1,v2,...')

  const { st } = await ensureDaemonHealthy({ noReload: hasFlag('no-reload'), restoreOnReload: true })
  // Ensure canonical asset is loaded if stage is currently empty.
  const status = await invokeTool(st, 'game_ext_workbench_status', {})
  if (!status?.asset) {
    const defaultAsset = join(st.workbenchDir ?? DEFAULT_ASSETS_DIR, 'suv.json')
    if (!existsSync(defaultAsset)) {
      throw new Error(`No asset loaded and ${defaultAsset} not found. Run: node engine/sf/workbench.mjs run richter-all --bake`)
    }
    await cmdLoad({ st, file: defaultAsset, id: 'suv', hotSwap: false, quiet: true })
  }

  let shotSpec
  try {
    shotSpec = resolveWorkbenchShot(shotName)
  } catch {
    shotSpec = { name: shotName, preset: shotName }
  }

  mkdirSync(outDir, { recursive: true })
  const t0 = performance.now()
  const results = []
  try {
    // Stage shot environment/scenario/lighting/camera once in one batched call before sweeping knob values.
    await stageShotWithFallback(st, {
      ...(shotSpec.env ? { env: shotSpec.env } : {}),
      ...(shotSpec.scenario ? { scenario: shotSpec.scenario } : {}),
      ...(shotSpec.light ? { light: shotSpec.light } : {}),
      ...(shotSpec.hour !== undefined ? { hour: Number(shotSpec.hour) } : {}),
      ...(shotSpec.preset ? { preset: shotSpec.preset } : {}),
    })

    let baselinePath = null
    for (let i = 0; i < values.length; i++) {
      const val = values[i]
      await cmdKnobs({ st, patch: { [knob]: val }, quiet: true })
      const valTag = String(val).replace(/[^a-zA-Z0-9._-]+/g, '_')
      const outFile = join(outDir, `${shotSpec.name}-${knob}-${valTag}.png`)
      const info = await cmdShot({
        st,
        out: outFile,
        crop: cropSpec,
        ...(baselinePath ? { baseline: baselinePath } : {}),
        quiet: true,
      })
      if (i === 0) baselinePath = outFile
      await checkSessionHealth(st, `sweep:${knob}=${val}`)
      results.push({ value: val, ...info })
    }
  } finally {
    await cmdKnobs({ st, reset: true, quiet: true }).catch(() => {})
  }

  const summary = {
    ok: true,
    git: gitStamp(),
    knob,
    shot: shotSpec.name,
    crop: cropSpec ?? null,
    outDir,
    totalMs: Math.round(performance.now() - t0),
    results,
  }
  writeFileSync(join(outDir, 'sweep.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary, null, 2))
  return summary
}

async function cmdCheck() {
  const t0 = performance.now()
  const noStart = hasFlag('no-start')
  const { st, autoStarted, autoReloaded } = noStart
    ? { st: readDaemonState(), autoStarted: false, autoReloaded: false }
    : await ensureDaemonHealthy({
      noReload: hasFlag('no-reload'),
      restoreOnReload: true,
    })
  const health = await checkSessionHealth(st, 'check')
  const asset = (await invokeTool(st, 'game_ext_workbench_status', {}))?.asset
  if (asset?.heroMesh && asset.renderer !== 'hero-mesh' && asset.renderer !== 'husk') throw new Error(`Hero mesh inactive: ${JSON.stringify(asset.heroMesh)}`)

  let staticChecks = null
  if (hasFlag('static')) {
    const tsc = spawnSync('npm', ['--prefix', ENGINE_ROOT, 'run', 'typecheck'], { encoding: 'utf8' })
    if (tsc.status !== 0) {
      throw new Error(`Static typecheck failed (exit ${tsc.status}):\n${tsc.stdout}\n${tsc.stderr}`)
    }
    const suvPath = join(st.workbenchDir ?? DEFAULT_ASSETS_DIR, 'suv.json')
    let seamAudit = null
    if (existsSync(suvPath)) {
      const { auditBakedCarSeams } = await import(join(here, 'trim-guard.mjs'))
      const report = auditBakedCarSeams(JSON.parse(readFileSync(suvPath, 'utf8')))
      seamAudit = { asset: suvPath, ok: report.ok, counts: report.counts, summary: report.summary }
    }
    staticChecks = { typecheck: 'ok', seamAudit }
  }

  const out = {
    ok: true,
    worktreeRoot: WORKTREE_ROOT,
    statePath,
    workbenchDir: st.workbenchDir,
    sessionId: st.sessionId,
    autoStarted,
    autoReloaded,
    health,
    ...(staticChecks ? { staticChecks } : {}),
    renderer: asset?.renderer ?? null,
    heroMesh: asset?.heroMesh ?? null,
    ms: Math.round(performance.now() - t0),
  }
  console.log(JSON.stringify(out, null, 2))
  return out
}

async function cmdRun() {
  const t0 = performance.now()
  const suiteArg = positionals[1] ?? 'richter-all'
  const shotFilter = flag('shots')
  const resolved = resolveWorkbenchSuite(suiteArg, shotFilter)
  const outDir = resolve(flag('out', join(DEFAULT_RENDERS_DIR, `${resolved.suite}-${Date.now()}`)))
  const wantBake = hasFlag('bake')
  const wantBakeHero = hasFlag('bake-hero')
  const wantAutoCrops = hasFlag('crops')
  const refsArg = flag('refs')
  const glbPath = resolve(flag('glb', resolved.glb || DEFAULT_HERO_GLB))
  const baselineArg = flag('baseline')
  const cropSpec = flag('crop')
  const knobsArg = flag('knobs')
  const noReload = hasFlag('no-reload')

  const { st, autoStarted, autoReloaded } = await ensureDaemonHealthy({ noReload, restoreOnReload: false })
  // A daemon this run started is stopped when it ends, however it ends (#584: idle daemons held both GPU turns and
  // starved other lanes' captures); `--keep` leaves it warm for the next run.
  try {
    return await runWith(st, { t0, resolved, outDir, wantBake, wantBakeHero, wantAutoCrops, refsArg, glbPath, baselineArg, cropSpec, knobsArg, autoStarted, autoReloaded })
  } finally {
    if (autoStarted && !hasFlag('keep')) {
      let live = st
      try { live = JSON.parse(readFileSync(statePath, 'utf8')) } catch { /* gone already */ }
      await stopDaemonProcess(live)
      console.error(`workbench: stopped the daemon this run started (pid ${live.pid}); --keep leaves it running`)
    }
  }
}

async function runWith(st, { t0, resolved, outDir, wantBake, wantBakeHero, wantAutoCrops, refsArg, glbPath, baselineArg, cropSpec, knobsArg, autoStarted, autoReloaded }) {
  const assetDir = resolve(st.workbenchDir ?? DEFAULT_ASSETS_DIR)
  const assetPath = join(assetDir, `${resolved.assetId}.json`)
  const provJsonPath = join(assetDir, `${resolved.assetId}.prov.json`)
  const provBinPath = join(assetDir, `${resolved.assetId}.prov.bin`)

  let bakeInfo = null
  const needFullBake = wantBake || !existsSync(assetPath)
  if (needFullBake || wantBakeHero) {
    bakeInfo = await cmdBake({
      glb: glbPath,
      id: resolved.assetId,
      outDir: assetDir,
      heroOnly: wantBakeHero && !needFullBake,
      provenance: true,
      cache: !hasFlag('no-cache'),
      swap: false,
      // In this process, with this checkout's code: never in a daemon that may predate it.
      offline: true,
      quiet: true,
    })
  }

  const allowBlankRun = hasFlag('allow-blank')
  const firstEnv = resolved.shots[0]?.env
  if (firstEnv) {
    const activeEnv = (await invokeTool(st, 'game_ext_workbench_status', {}))?.environment ?? 'podium'
    if (firstEnv !== activeEnv) {
      await invokeTool(st, 'game_ext_workbench_env', { environment: firstEnv })
    }
  }

  await cmdLoad({ st, file: assetPath, id: resolved.assetId, hotSwap: false, quiet: true })
  const expectedHero = JSON.parse(readFileSync(assetPath, 'utf8')).heroMesh
  if (Object.hasOwn(WORKBENCH_SUITES, resolved.suite) && !expectedHero) throw new Error(`${resolved.suite} requires a heroMesh descriptor. Bake the asset again.`)

  if (knobsArg) {
    await cmdKnobs({ st, patch: loadJsonArg(knobsArg), quiet: true })
  }

  mkdirSync(outDir, { recursive: true })
  const cropsDir = join(outDir, 'crops')
  const allRoiTiles = []
  const allCropsMap = {}
  let contactSheetPath = null
  let refCompareInfo = null
  let scorecardInfo = null
  const rendered = []
  const saveRun = () => {
    const manifest = {
      ok: rendered.length === resolved.shots.length,
      git: gitStamp(),
      suite: resolved.suite,
      assetId: resolved.assetId,
      assetPath,
      outDir,
      autoStarted,
      autoReloaded,
      baked: Boolean(bakeInfo),
      ...(bakeInfo?.heroOnly ? { heroOnlyBake: true } : {}),
      renderer: rendered[0]?.renderer,
      heroMesh: rendered[0]?.heroMesh ?? null,
      shotCount: rendered.length,
      ...(wantAutoCrops ? { crops: allCropsMap, contactSheet: contactSheetPath } : {}),
      ...(refCompareInfo?.path ? { refCompare: refCompareInfo.path, refComparePairs: refCompareInfo.pairs.length } : {}),
      ...(scorecardInfo ? { scorecard: scorecardInfo } : {}),
      totalMs: Math.round(performance.now() - t0),
      shots: rendered,
    }
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    return manifest
  }
  saveRun()
  // Isolate paint variants across sequential suite shots: shots that omit `variant`
  // reset cleanly to `'white'` (or the asset's default variant) instead of inheriting
  // an adjacent black/navy/green shot's paint.
  let suiteDefaultVariant
  try {
    const cur = await invokeTool(st, 'game_ext_workbench_status', {})
    const vars = cur?.asset?.variants
    if (Array.isArray(vars) && vars.length) {
      suiteDefaultVariant = vars.includes('white') ? 'white' : vars[0]
    }
  } catch { /* non-variant asset */ }
  for (const shot of resolved.shots) {
    const outFile = join(outDir, `${shot.name}.png`)
    const { _roiTiles, _stagedAsset, ...info } = await cmdShot({
      st,
      out: outFile,
      shotName: shot.name,
      assetId: resolved.assetId,
      allowBlank: shot.allowBlank ?? allowBlankRun,
      env: shot.env,
      light: shot.light,
      hour: shot.hour,
      fog: shot.fog,
      rain: shot.rain,
      scenario: shot.scenario,
      preset: shot.preset,
      at: shot.at,
      look: shot.look,
      fov: shot.fov,
      variant: shot.variant ?? suiteDefaultVariant,
      paint: shot.paint,
      strobe: shot.strobe,
      probeSize: shot.probeSize,
      surfaceMask: shot.surfaceMask,
      debug: shot.debug,
      crop: shot.crop ?? cropSpec,
      crops: wantAutoCrops,
      cropsDir,
      deferContactSheet: true,
      returnRoiTiles: true,
      baseline: baselineArg,
      quiet: true,
    })
    if (Array.isArray(_roiTiles) && _roiTiles.length) {
      for (const t of _roiTiles) {
        allRoiTiles.push(t)
        allCropsMap[t.roi] = t.path
      }
    }
    const health = await checkSessionHealth(st, `run:${shot.name}`)
    const asset = _stagedAsset ?? (await invokeTool(st, 'game_ext_workbench_status', {}))?.asset
    if (expectedHero && asset?.renderer !== 'hero-mesh') throw new Error(`Hero renderer inactive after ${shot.name}: ${JSON.stringify(asset?.heroMesh)}`)
    rendered.push({ name: shot.name, ...info, health, renderer: asset?.renderer, heroMesh: asset?.heroMesh })
    saveRun()
    console.error(`Captured ${shot.name} (${rendered.length}/${resolved.shots.length})`)
  }

  // Let the page's strobes follow the clock again for whoever uses it next.
  await invokeOp(st, 'eval', { expression: 'engine.setLampPhases(null)' }, 'act').catch(() => null)

  if (wantAutoCrops && allRoiTiles.length) {
    const sheet = buildContactSheetRgba(allRoiTiles)
    if (sheet) {
      mkdirSync(cropsDir, { recursive: true })
      contactSheetPath = join(cropsDir, 'contact-sheet.png')
      writeFileSync(contactSheetPath, writePng(sheet.width, sheet.height, sheet.data))
    }
  }

  if (refsArg) {
    refCompareInfo = generateRefCompareFromDir(refsArg, outDir, cropsDir)
  }

  // Every `<id>-all` run ends with the diff oracle (into <out>/oracle) and the output gates' scorecard (#584).
  // `--no-oracle` skips the oracle (its gates then read `--oracle <dir>` or stay unmeasured), `--no-gates` both.
  if (/-all$/.test(resolved.suite) && !hasFlag('no-gates')) {
    let oracleDir = flag('oracle') ? resolve(flag('oracle')) : null
    if (!oracleDir && !hasFlag('no-oracle') && expectedHero) {
      oracleDir = join(outDir, 'oracle')
      try {
        await cmdDiffOracle({ st, id: resolved.assetId, shots: DIFF_ORACLE_SHOTS.join(','), out: oracleDir, asset: assetPath, glb: glbPath, quiet: true })
      } catch (err) {
        console.error(`diff-oracle failed, its gates stay unmeasured: ${err?.message ?? err}`)
        oracleDir = null
      }
    }
    const { runGates, writeScorecard, scorecardText } = await import('./gates/run.mjs')
    const card = await runGates({ id: resolved.assetId, bakeDir: assetDir, captureDir: outDir, oracleDir, strict: hasFlag('strict') })
    scorecardInfo = { ...writeScorecard(outDir, card), counts: card.counts, exit: card.exit }
    console.error(scorecardText(card))
    process.exitCode = card.exit
  }

  const manifest = saveRun()
  // A run whose manifest does not say how its strobes and seat eye were pinned fails (sf/capture-pins.mjs).
  const pinProblems = capturePinProblems(manifest, { id: resolved.assetId })
  if (pinProblems.length) {
    console.error(`capture pins: ${pinProblems.join('; ')}`)
    process.exitCode = 1
  }
  console.log(JSON.stringify(manifest, null, 2))
  return manifest
}

async function cmdState(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const action = opts.action ?? positionals[1]
  if (!action) throw new Error('state requires <action> [jsonParams]')
  const params = opts.params ?? (positionals[2] ? JSON.parse(positionals[2]) : {})
  const res = await invokeTool(st, 'game_ext_workbench_action', { action, params })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdMask(opts = {}) {
  const maskDir = resolve(opts.maskDir ?? positionals[1] ?? '')
  const view = opts.view ?? positionals[2]
  const op = opts.op ?? positionals[3]
  const cls = opts.cls ?? flag('class')
  if (!maskDir || !view || !op || cls === undefined) {
    throw new Error('mask requires <maskDir> <view> <op> --class <cls>')
  }
  const parseNums = (s) => String(s).split(',').map(Number)
  const parsePts = (s) => String(s).split(';').filter(Boolean).map((p) => p.split(',').map(Number))
  const body = {
    maskDir,
    view,
    op,
    cls: /^\d+$/.test(String(cls)) ? Number(cls) : String(cls),
    ...(opts.rect ?? flag('rect') ? { rect: opts.rect ?? parseNums(flag('rect')) } : {}),
    ...(opts.circle ?? flag('circle') ? { circle: opts.circle ?? parseNums(flag('circle')) } : {}),
    ...(opts.polygon ?? opts.points ?? flag('points') ? { polygon: opts.polygon ?? opts.points ?? parsePts(flag('points')) } : {}),
    ...(opts.seed ?? opts.start ?? flag('start') ? { seed: opts.seed ?? opts.start ?? parseNums(flag('start')) } : {}),
    ...(opts.rebake ? { rebake: opts.rebake } : (hasFlag('swap') || flag('glb')) && flag('glb') && flag('id') ? {
      rebake: { glb: resolve(flag('glb')), id: flag('id'), maskDir },
    } : {}),
  }

  let running = null
  try { running = readDaemonState() } catch { /* offline mask fallback */ }
  if (running) {
    const res = body.rebake && (opts.swap ?? hasFlag('swap'))
      ? await invokeTool(running, 'game_ext_workbench_mask_patch', body)
      : await callJson(`${running.serverUrl}/workbench/mask`, null, body)
    console.log(JSON.stringify(res, null, 2))
    return res
  }

  const { patchSemanticMask } = await import(join(here, 'asset-masks.mjs'))
  const res = patchSemanticMask(maskDir, body)
  console.log(JSON.stringify({ ok: true, ...res }, null, 2))
  return res
}

async function cmdLight(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const raw = opts.preset ?? positionals[1]
  let patch = {}
  if (raw) {
    if (typeof raw === 'string' && raw.trim().startsWith('{')) patch = JSON.parse(raw)
    else patch = { preset: raw }
  }
  const rigYaw = opts.rigYawDeg ?? flag('rig-yaw')
  const sunAz = opts.sunAzimuthDeg ?? flag('sun-az')
  const sunEl = opts.sunElevationDeg ?? flag('sun-el')
  const gloss = opts.floorGloss ?? flag('gloss')
  const darkVoid = opts.darkBackdrop ?? flag('void')
  const overcast = opts.overcast ?? flag('overcast')
  const fogVal = opts.fog ?? flag('fog')
  const hour = opts.hour ?? flag('hour')
  if (rigYaw !== undefined) patch.rigYawDeg = Number(rigYaw)
  if (sunAz !== undefined) patch.sunAzimuthDeg = Number(sunAz)
  if (sunEl !== undefined) patch.sunElevationDeg = Number(sunEl)
  if (gloss !== undefined) patch.floorGloss = Number(gloss)
  if (darkVoid !== undefined) { patch.darkBackdrop = Number(darkVoid); patch.envDim = Number(darkVoid) }
  if (overcast !== undefined) patch.overcast = Number(overcast)
  if (fogVal !== undefined) patch.fog = Number(fogVal)
  if (hour !== undefined) patch.hour = Number(hour)
  const res = await invokeTool(st, 'game_ext_workbench_lighting', patch)
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdEnv(opts = {}) {
  const st = opts.st ?? readDaemonState()
  const environment = opts.environment ?? positionals[1] ?? 'podium'
  const res = await invokeTool(st, 'game_ext_workbench_env', { environment })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdBatch() {
  const specFile = resolve(positionals[1] ?? '')
  if (!specFile || !existsSync(specFile)) throw new Error('batch requires an existing <spec.json>')
  const steps = JSON.parse(readFileSync(specFile, 'utf8'))
  if (!Array.isArray(steps)) throw new Error('batch spec must be a JSON array')
  for (const step of steps) {
    switch (step.op) {
      case 'reload': await cmdReload(step); break
      case 'bake': await cmdBake(step); break
      case 'load': await cmdLoad(step); break
      case 'shot': await cmdShot(step); break
      case 'pick': await cmdPick(step); break
      case 'knobs': {
        const { op: _op, reset, get, patch, ...direct } = step
        await cmdKnobs({
          reset: Boolean(reset),
          get: Boolean(get),
          patch: patch ?? (Object.keys(direct).length ? direct : undefined),
        })
        break
      }
      case 'state': case 'action': await cmdState(step); break
      case 'mask': await cmdMask(step); break
      case 'debug': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_debug_view', { mode: step.mode })
        break
      }
      case 'camera': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_camera', step)
        break
      }
      case 'lighting': case 'light': {
        const st = readDaemonState()
        const { op: _op, ...patch } = step
        await invokeTool(st, 'game_ext_workbench_lighting', patch)
        break
      }
      case 'env': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_env', { environment: step.environment ?? 'podium' })
        break
      }
      default:
        throw new Error(`unknown batch step op "${step.op}"`)
    }
  }
}

/** Evaluates an expression on the warm page and returns its value, with room for long GPU work. */
async function evalPage(st, expression, timeoutMs = 180_000) {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId, agentId: 'workbench-cli', access: 'act', op: 'eval', timeoutMs,
    params: { expression, awaitPromise: true },
  })
  return res.result?.value
}

/**
 * Diff oracle (#696): stages each shot, draws the raw source GLB and the baked hero with the same camera
 * (engine/page/oracle-glb.ts), and ranks where they disagree (engine/sf/oracle-diff.mjs). Writes defects.json, the
 * beauty shot, per-channel overlays, and the raw capture planes for offline re-analysis.
 */
async function cmdDiffOracle(opts = {}) {
  const t0 = performance.now()
  const oracle = await import('./oracle-diff.mjs')
  const shots = String(opts.shots ?? flag('shots', DIFF_ORACLE_SHOTS.join(','))).split(',').map((s) => s.trim()).filter(Boolean).map(resolveWorkbenchShot)
  const outDir = resolve(opts.out ?? flag('out', join(DIFF_ORACLE_ROOT, `run-${Date.now()}`)))
  const id = String(opts.id ?? flag('id', 'suv'))
  const glbPath = resolve(opts.glb ?? flag('glb', heroVehicle(id)?.glb ?? DEFAULT_HERO_GLB))
  const ss = Math.max(1, Math.min(4, Math.round(Number(flag('ss', '2')))))
  const top = Math.max(1, Math.round(Number(flag('top', '8'))))
  const baselinePath = !opts.st && flag('baseline') ? resolve(flag('baseline')) : null
  const baseline = baselinePath ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null
  const st = opts.st ?? (await ensureDaemonHealthy({ noReload: hasFlag('no-reload') })).st
  const assetDir = resolve(st.workbenchDir ?? DEFAULT_ASSETS_DIR)
  const assetArg = opts.asset ?? (opts.st ? null : flag('asset'))
  const assetPath = assetArg ? resolve(assetArg) : join(assetDir, `${id}.json`)
  if (!assetArg && !opts.st && (hasFlag('bake') || !existsSync(assetPath))) {
    await cmdBake({ glb: glbPath, id, outDir: assetDir, provenance: false, cache: !hasFlag('no-cache'), swap: false, quiet: true })
  }
  const record = JSON.parse(readFileSync(assetPath, 'utf8'))
  if (!record.heroMesh) throw new Error(`${assetPath} has no heroMesh: the oracle compares hero cars only`)
  const pack = await oracle.buildOraclePack({ glbPath, outDir: assetDir, id, pose: heroVehicle(id)?.pose ?? DEFAULT_HERO_POSE })
  const hero = await oracle.loadHeroLookup(assetPath)
  const heroMeshUrl = `/workbench/asset/${record.heroMesh.url}`
  await oracle.prepareOverlays({ drawText: drawBitmapText })

  const firstEnv = shots[0]?.env
  if (firstEnv && (await invokeTool(st, 'game_ext_workbench_status', {}))?.environment !== firstEnv) {
    await invokeTool(st, 'game_ext_workbench_env', { environment: firstEnv })
  }
  await cmdLoad({ st, file: assetPath, id, hotSwap: false, quiet: true })
  const variants = (await invokeTool(st, 'game_ext_workbench_status', {}))?.asset?.variants
  const variant = Array.isArray(variants) && variants.includes('white') ? 'white' : undefined
  const loaded = await evalPage(st, `engine.oracle().then((o) => o.load(${JSON.stringify(`/workbench/asset/${pack.file}`)}))`)
  if (!loaded?.indexCount) throw new Error(`oracle pack did not load: ${JSON.stringify(loaded)}`)

  mkdirSync(outDir, { recursive: true })
  const tag = `oracle-${Date.now()}`
  const results = []
  for (const shot of shots) {
    const beautyPath = join(outDir, `${shot.name}.png`)
    await cmdShot({ st, out: beautyPath, shotName: shot.name, env: shot.env, light: shot.light, hour: shot.hour, scenario: shot.scenario,
      preset: shot.preset, at: shot.at, look: shot.look, fov: shot.fov, variant: shot.variant ?? variant, allowBlank: true, quiet: true,
      baseline: false }) // the oracle's --baseline is a defects.json, not the shot's image baseline
    const cap = await evalPage(st, `engine.oracle().then((o) => o.capture(${JSON.stringify({ name: `${tag}-${shot.name}`, ss, heroMesh: heroMeshUrl })}))`)
    if (!cap?.path) throw new Error(`oracle capture failed for ${shot.name}: ${JSON.stringify(cap)}`)
    const capturePath = join(outDir, `${shot.name}.capture.bin`)
    copyFileSync(cap.path, capturePath)
    rmSync(cap.path, { force: true })
    const capture = oracle.decodeCapture(readFileSync(capturePath))
    const analysis = oracle.analyzeCapture(capture, { shot: shot.name, top })
    // Status first, so a new or worse blob below the top N is still picked and drawn.
    if (baseline) {
      oracle.compareWithBaseline(baseline, { shots: [{ shot: shot.name, blobs: analysis.blobs }] })
      oracle.promoteChanged(analysis.blobs, { top })
    }
    // Blame each listed blob with the page's own pick at an in-blob pixel (the camera is still the capture's).
    for (const blob of analysis.blobs.filter(oracle.isListed)) {
      const res = await invokeTool(st, 'game_ext_workbench_pick', { u: blob.pickUv[0], v: blob.pickUv[1] })
      blob.pick = oracle.summarizePick(res, hero)
    }
    const overlays = oracle.writeOverlays(outDir, shot.name, readPng(readFileSync(beautyPath)), capture, analysis)
    await checkSessionHealth(st, `diff-oracle:${shot.name}`)
    results.push({ shot: shot.name, beauty: beautyPath, capture: capturePath, overlays, alignment: analysis.alignment,
      channels: analysis.channels, smoothness: analysis.smoothness, blobs: analysis.blobs })
    const sm = analysis.smoothness, side = (v) => `fine ${v.fine} mid ${v.mid} lines ${v.lines} wobble ${v.straightness?.wobbleDeg}${v.pass ? '' : ' FAIL'}`
    console.error(`diff-oracle ${shot.name}: ${analysis.blobs.filter(oracle.isListed).length} listed of ${analysis.blobs.length} blobs, depth residual p50 ${analysis.alignment.depthP50} p95 ${analysis.alignment.depthP95} fine cells (${cap.ms} ms capture); crumple baked ${side(sm.baked)}, source ${side(sm.raw)}`)
  }
  const report = {
    ok: true, version: 1, git: gitStamp(), asset: assetPath, glb: glbPath, pack: pack.path, ss, top, outDir,
    at: new Date().toISOString(), totalMs: Math.round(performance.now() - t0), shots: results,
  }
  if (baseline) report.baseline = { path: baselinePath, ...oracle.compareWithBaseline(baseline, report) }
  writeFileSync(join(outDir, 'defects.json'), JSON.stringify(report, null, 2))
  if (!opts.quiet) console.log(JSON.stringify(oracle.summarizeReport(report), null, 2))
  return report
}

async function cmdInspect() {
  const carPath = resolve(positionals[1] ?? '')
  if (!carPath || !existsSync(carPath)) throw new Error('inspect requires an existing <car.json>')
  const { DETAIL_SIZE } = await import(join(here, 'detail.mjs'))
  const { decodeSurface } = await import(join(ENGINE_ROOT, 'page', 'fine.ts'))
  const car = JSON.parse(readFileSync(carPath, 'utf8'))
  const look = car.looks?.[0]
  if (!look) throw new Error(`${carPath} has no looks[0]`)
  const [w, h, d] = look.size
  const surf = look.surface ? decodeSurface(look.surface) : new Uint32Array(0)
  const outDir = flag('atlas-out')
  const bg = (flag('bg', '195,180,150')).split(',').map(Number)
  const written = []
  if (outDir && car.detail?.png) {
    mkdirSync(resolve(outDir), { recursive: true })
    const png = readPng(Buffer.from(car.detail.png, 'base64'))
    const slots = { right: [0, 0, w * 4, h * 4], left: [0, 328, w * 4, h * 4], top: [0, 656, w * 4, d * 4], front: [1032, 0, d * 4, h * 4], rear: [1032, 328, d * 4, h * 4] }
    for (const [name, [sx, sy, sw, sh]] of Object.entries(slots)) {
      const out = new Uint8Array(sw * sh * 4)
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const so = ((sy + (sh - 1 - y)) * DETAIL_SIZE[0] + sx + x) * 4
        const doff = (y * sw + x) * 4
        const a = png.data[so + 3] / 255
        out[doff] = Math.round(png.data[so] * a + bg[0] * (1 - a))
        out[doff + 1] = Math.round(png.data[so + 1] * a + bg[1] * (1 - a))
        out[doff + 2] = Math.round(png.data[so + 2] * a + bg[2] * (1 - a))
        out[doff + 3] = 255
      }
      const p = join(resolve(outDir), `atlas-${name}.png`)
      writeFileSync(p, writePng(sw, sh, out))
      written.push(p)
    }
  }
  console.log(JSON.stringify({ ok: true, id: car.id ?? basename(carPath, '.json'), size: [w, h, d], paletteCount: look.palette?.length ?? 0, surfaceCorners: surf.length >>> 1, variants: (car.variants ?? []).map((v) => v.name), written }, null, 2))
}

async function main() {
  if (!cmd || hasFlag('help')) {
    console.log(formatUsage())
    process.exit(hasFlag('help') ? 0 : 1)
  }
  switch (cmd) {
    case 'run': await cmdRun(); break
    case 'check': await cmdCheck(); break
    case 'serve': await cmdServe(); break
    case 'stop': await cmdStop(); break
    case 'reload': await cmdReload(); break
    case 'bake': await cmdBake(); break
    case 'load': await cmdLoad(); break
    case 'shot': await cmdShot(); break
    case 'knobs': await cmdKnobs(); break
    case 'sweep': await cmdSweep(); break
    case 'light': await cmdLight(); break
    case 'env': await cmdEnv(); break
    case 'pick': await cmdPick(); break
    case 'state': await cmdState(); break
    case 'mask': await cmdMask(); break
    case 'inspect': await cmdInspect(); break
    case 'diff-oracle': await cmdDiffOracle(); break
    case 'batch': await cmdBatch(); break
    default:
      throw new Error(`unknown command "${cmd}". Run with --help for usage.`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
