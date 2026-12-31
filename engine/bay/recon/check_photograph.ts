#!/usr/bin/env node
// Geometric verification for `photograph.ts` (#1867).
// Places single bright 10 cm cells at known world coordinates across different depths and corners,
// photographs them across multiple headings, pitches, focal lengths and aspects (native + resampled),
// locates each marker directly in the PNG, checks error <= 1.5 px against `world.View.project`,
// verifies `--depth` / `.cells.bin` hits, and proves a 1-cell camera shift fails the bar.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { cameraBasis, photographShots, projectPoint, type Shot } from './photograph.ts'
import type { Bytes, Vec3 } from '../../sf/shapes.ts'

/** A picture as `decodePng` reads it: `bpp` bytes a pixel, 3 or 4. */
interface DecodedPng { width: number; height: number; bpp: number; data: Bytes }
/** Pixels that hang together and are taken for one marker: their middle, how many, and the box they fill. */
interface Blob { cx: number; cy: number; pixels: number; box: [minX: number, minY: number, maxX: number, maxY: number] }
/** One cell placed for a camera to find, and its middle in metres. */
interface Marker { cell: Vec3; centreMetres: Vec3; depthM: number; label: string; /** Where world.py says it falls, when that was asked: pixels, then its depth. */ pred?: Vec3 }
interface CameraMarkers { shot: Shot; markers: Marker[] }
/** How one marker was found: pixels, and whether the `.depth` and `.cells.bin` files name its cell there (null where they were not read). */
interface FoundMarker { label: string; cell: Vec3; pred: [x: number, y: number]; found: [x: number, y: number]; dx: number; dy: number; err: number; pixels: number; depthHitOk: boolean | null }
/** `reason` and no `allDepthOk`: a marker was not found at all. */
interface Evaluation { ok: boolean; reason?: string; maxErr: number; allDepthOk?: boolean; blobs: number; perMarker: FoundMarker[] }

const HERE = dirname(fileURLToPath(import.meta.url))
const RECON_PY = join(homedir(), '.village', 'engine', 'bay', 'recon-1867', 'venv', 'bin', 'python')
// Vivid red LAMP (material=15, colour=colour(0,4)=20): self-emissive on every face, high R-B contrast vs blue sky.
const MARKER_KIND = 15 | (20 << 8)
const MAX_ERR_PX = 1.5

/** Minimal pure-Node 8-bit RGB/RGBA PNG decoder (filters 0..4). */
function decodePng(buf: Buffer): DecodedPng {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) throw new Error('Not a valid PNG file')
  }
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0
  const idat: Buffer[] = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType}`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const out = new Uint8Array(width * height * bpp)
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c)
  }
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const srcOff = y * (stride + 1) + 1
    const dstOff = y * stride
    const prevOff = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const f = raw[srcOff + x]
      const a = x >= bpp ? out[dstOff + x - bpp] : 0
      const b = y > 0 ? out[prevOff + x] : 0
      const c = (x >= bpp && y > 0) ? out[prevOff + x - bpp] : 0
      let v: number
      if (filter === 0) v = f
      else if (filter === 1) v = (f + a) & 255
      else if (filter === 2) v = (f + b) & 255
      else if (filter === 3) v = (f + ((a + b) >> 1)) & 255
      else if (filter === 4) v = (f + paeth(a, b, c)) & 255
      else throw new Error(`Unknown PNG filter ${filter}`)
      out[dstOff + x] = v
    }
  }
  return { width, height, bpp, data: out }
}

/**
 * Find marker blobs globally across the entire PNG (without peeking at predicted positions):
 * 1. Detect red-dominant seed components (`r - b > 25 && r - g > 12`, zero false positives on blue sky or white clouds).
 * 2. Around each seed component, estimate the local sky/cloud background RGB from the 2 px ring 24 px away,
 *    and grow the full cube silhouette (`||rgb - localBg|| > 32`) connected to the seed so both sunlit and shaded
 *    faces of the 10 cm cube contribute equally to its unweighted geometric centroid.
 * Returns blobs in `world.View` pixel coordinates (pixel index `ix` has centre `ix + 0.5`).
 */
function findMarkersInPng(png: DecodedPng): Blob[] {
  const { width, height, bpp, data } = png
  const seedMask = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * bpp
      const r = data[i], g = data[i + 1], b = data[i + 2]
      if (r - b > 25 && r - g > 12 && r > 70) {
        seedMask[y * width + x] = 1
      }
    }
  }

  const visitedSeed = new Uint8Array(width * height)
  const seedGroups: { pixels: number[]; minX: number; maxX: number; minY: number; maxY: number }[] = []
  const queue: number[] = []
  for (let y0 = 0; y0 < height; y0++) {
    for (let x0 = 0; x0 < width; x0++) {
      const start = y0 * width + x0
      if (!seedMask[start] || visitedSeed[start]) continue
      visitedSeed[start] = 1
      queue.length = 0
      queue.push(start)
      let head = 0
      const pixels: number[] = []
      let minX = x0, maxX = x0, minY = y0, maxY = y0
      while (head < queue.length) {
        const idx = queue[head++]
        const x = idx % width, y = (idx - x) / width
        pixels.push(idx)
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy
          if (ny < 0 || ny >= height) continue
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx
            if (nx < 0 || nx >= width) continue
            const nIdx = ny * width + nx
            if (seedMask[nIdx] && !visitedSeed[nIdx]) {
              visitedSeed[nIdx] = 1
              queue.push(nIdx)
            }
          }
        }
      }
      if (pixels.length >= 2 && pixels.length <= 2000) {
        seedGroups.push({ pixels, minX, maxX, minY, maxY })
      }
    }
  }

  const blobs: Blob[] = []
  const grownSeen = new Uint8Array(width * height)
  for (const grp of seedGroups) {
    // Estimate local sky/cloud background from the border of a padded box around the seed group.
    const pad = 20
    const bx0 = Math.max(0, grp.minX - pad), bx1 = Math.min(width - 1, grp.maxX + pad)
    const by0 = Math.max(0, grp.minY - pad), by1 = Math.min(height - 1, grp.maxY + pad)
    const rs: number[] = [], gs: number[] = [], bs: number[] = []
    for (let x = bx0; x <= bx1; x++) {
      for (const y of [by0, by1]) {
        const i = (y * width + x) * bpp
        rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2])
      }
    }
    for (let y = by0 + 1; y < by1; y++) {
      for (const x of [bx0, bx1]) {
        const i = (y * width + x) * bpp
        rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2])
      }
    }
    rs.sort((a, b) => a - b); gs.sort((a, b) => a - b); bs.sort((a, b) => a - b)
    const mid = rs.length >> 1
    const bgR = rs[mid], bgG = gs[mid], bgB = bs[mid]

    // Flood-fill all cube pixels differing from local background inside the padded window, seeded from grp.pixels.
    queue.length = 0
    for (const idx of grp.pixels) {
      if (!grownSeen[idx]) { grownSeen[idx] = 1; queue.push(idx) }
    }
    if (!queue.length) continue
    let head = 0
    let sumX = 0, sumY = 0, count = 0
    let minX = grp.minX, maxX = grp.maxX, minY = grp.minY, maxY = grp.maxY
    while (head < queue.length) {
      const idx = queue[head++]
      const x = idx % width, y = (idx - x) / width
      sumX += x + 0.5
      sumY += y + 0.5
      count++
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy
        if (ny < by0 || ny > by1) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx
          if (nx < bx0 || nx > bx1) continue
          const nIdx = ny * width + nx
          if (grownSeen[nIdx]) continue
          const p = nIdx * bpp
          const pr = data[p], pg = data[p + 1], pb = data[p + 2]
          const dr = pr - bgR, dg = pg - bgG, db = pb - bgB
          // Only grow into warm/red cube pixels (sunlit or shaded), never leaking into blue sky or white/grey clouds.
          if (seedMask[nIdx] || (pr > pb + 5 && dr * dr + dg * dg + db * db > 32 * 32)) {
            grownSeen[nIdx] = 1
            queue.push(nIdx)
          }
        }
      }
    }
    if (count >= 4 && count <= 2500) {
      blobs.push({ cx: sumX / count, cy: sumY / count, pixels: count, box: [minX, minY, maxX, maxY] })
    }
  }
  return blobs.sort((a, b) => b.pixels - a.pixels)
}

/**
 * Place one single cell along a camera's ray at fractional screen offset `(uFrac, vFrac)` in `[-0.5, 0.5]`
 * and forward depth `depthM` (metres), snapped to an integer 10 cm cell `[cx, cy, cz]`.
 */
function placeMarkerCell(shot: Shot, uFrac: number, vFrac: number, depthM: number): Marker {
  const { forward, right, up } = cameraBasis(shot.heading, shot.pitch)
  const pxOff = uFrac * shot.w
  const pyOff = vFrac * shot.h
  const rx = depthM * (forward[0] + (pxOff / shot.f) * right[0] - (pyOff / shot.f) * up[0])
  const ry = depthM * (forward[1] + (pxOff / shot.f) * right[1] - (pyOff / shot.f) * up[1])
  const rz = depthM * (forward[2] + (pxOff / shot.f) * right[2] - (pyOff / shot.f) * up[2])
  const wx = shot.centre[0] + rx
  const wy = shot.centre[1] + ry
  const wz = shot.centre[2] + rz
  const cx = Math.floor(wx * 10)
  const cy = Math.floor(wy * 10)
  const cz = Math.floor(wz * 10)
  const centreMetres: Vec3 = [(cx + 0.5) / 10, (cy + 0.5) / 10, (cz + 0.5) / 10]
  return { cell: [cx, cy, cz], centreMetres, depthM, label: `(${uFrac >= 0 ? '+' : ''}${uFrac.toFixed(2)},${vFrac >= 0 ? '+' : ''}${vFrac.toFixed(2)})@${depthM}m` }
}

/** Verify our JS projection matches Python `engine/bay/recon/world.py`'s `View.project()` directly. */
function verifyAgainstWorldPy(camerasWithMarkers: CameraMarkers[]) {
  if (!existsSync(RECON_PY)) {
    console.log(`  note: ${RECON_PY} not found; skipping direct Python world.View cross-check`)
    return
  }
  const payload = camerasWithMarkers.map(({ shot, markers }) => ({
    name: shot.name,
    centre: shot.centre,
    heading: shot.heading,
    pitch: shot.pitch,
    w: shot.w,
    h: shot.h,
    f: shot.f,
    points: markers.map((m) => m.centreMetres),
  }))
  const pyCode = `
import json, sys, numpy as np
sys.path.insert(0, ${JSON.stringify(HERE)})
import world
items = json.loads(sys.stdin.read())
out = {}
for it in items:
    v = world.View(it['centre'], np.eye(3), it['heading'], it['pitch'], it['w'], it['h'], it['f'])
    x, y, d = v.project(it['points'])
    out[it['name']] = [[float(a), float(b), float(c)] for a, b, c in zip(x, y, d)]
print(json.dumps(out))
`
  const stdout = execFileSync(RECON_PY, ['-c', pyCode], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15_000,
  })
  // For each camera, x, y and depth of each of its points: what the program above prints.
  const pyPred: Record<string, Vec3[]> = JSON.parse(stdout)
  let maxDiff = 0
  for (const { shot, markers } of camerasWithMarkers) {
    const preds = pyPred[shot.name]
    for (let i = 0; i < markers.length; i++) {
      const [jx, jy, jd] = projectPoint(shot, markers[i].centreMetres)
      const [px, py, pd] = preds[i]
      maxDiff = Math.max(maxDiff, Math.abs(jx - px), Math.abs(jy - py), Math.abs(jd - pd))
      // Replace predicted coords with Python world.View.project directly so the bar checks against world.View itself.
      markers[i].pred = [px, py, pd]
    }
  }
  if (maxDiff > 1e-9) {
    throw new Error(`JS projectPoint diverges from world.py View.project by ${maxDiff}`)
  }
  console.log(`  ok   world.py View.project parity verified (max diff ${maxDiff.toExponential(2)})`)
}

function evaluateMarkers(pngPath: string, shot: Shot, markers: Marker[], depthPaths: { depth: string; cells: string } | null = null): Evaluation {
  const png = decodePng(readFileSync(pngPath))
  if (png.width !== shot.w || png.height !== shot.h) {
    throw new Error(`${shot.name}: PNG dimensions ${png.width}x${png.height} != requested ${shot.w}x${shot.h}`)
  }
  const blobs = findMarkersInPng(png)
  if (!blobs.length) {
    return { ok: false, reason: 'no markers detected in PNG', blobs: 0, maxErr: Infinity, perMarker: [] }
  }

  let depthU16: Uint16Array<ArrayBuffer> | null = null, cellsI32: Int32Array<ArrayBuffer> | null = null
  if (depthPaths && existsSync(depthPaths.depth) && existsSync(depthPaths.cells)) {
    const db = readFileSync(depthPaths.depth)
    const cb = readFileSync(depthPaths.cells)
    depthU16 = new Uint16Array(db.buffer, db.byteOffset, db.byteLength / 2)
    cellsI32 = new Int32Array(cb.buffer, cb.byteOffset, cb.byteLength / 4)
  }

  const used = new Set<number>()
  const perMarker: FoundMarker[] = []
  let maxErr = 0
  for (const m of markers) {
    const [px, py, pd] = m.pred ?? projectPoint(shot, m.centreMetres)
    let bestIdx = -1, bestDist = Infinity
    for (let i = 0; i < blobs.length; i++) {
      if (used.has(i)) continue
      const d = Math.hypot(blobs[i].cx - px, blobs[i].cy - py)
      if (d < bestDist) { bestDist = d; bestIdx = i }
    }
    if (bestIdx < 0) {
      return { ok: false, reason: `marker ${m.label} unmatched`, blobs: blobs.length, maxErr: Infinity, perMarker }
    }
    used.add(bestIdx)
    const b = blobs[bestIdx]
    const err = Math.hypot(b.cx - px, b.cy - py)
    if (err > maxErr) maxErr = err

    // Also verify `--depth` and `.cells.bin` at the predicted pixel (searching 3x3 around floor(px), floor(py) for exact hit).
    let depthHitOk: boolean | null = null
    if (depthU16 && cellsI32) {
      const ix0 = Math.floor(px), iy0 = Math.floor(py)
      let matched = false
      for (let dy = -1; dy <= 1 && !matched; dy++) {
        for (let dx = -1; dx <= 1 && !matched; dx++) {
          const ix = ix0 + dx, iy = iy0 + dy
          if (ix < 0 || ix >= shot.w || iy < 0 || iy >= shot.h) continue
          const pIdx = iy * shot.w + ix
          const cOff = pIdx * 4
          if (cellsI32[cOff] === m.cell[0] && cellsI32[cOff + 1] === m.cell[1] &&
              cellsI32[cOff + 2] === m.cell[2] && cellsI32[cOff + 3] === MARKER_KIND) {
            const wantDm = Math.hypot(
              m.centreMetres[0] - shot.centre[0],
              m.centreMetres[1] - shot.centre[1],
              m.centreMetres[2] - shot.centre[2],
            ) * 10
            if (Math.abs(depthU16[pIdx] - wantDm) <= 2.5) matched = true
          }
        }
      }
      depthHitOk = matched
    }

    perMarker.push({
      label: m.label,
      cell: m.cell,
      pred: [Number(px.toFixed(2)), Number(py.toFixed(2))],
      found: [Number(b.cx.toFixed(2)), Number(b.cy.toFixed(2))],
      dx: Number((b.cx - px).toFixed(2)),
      dy: Number((b.cy - py).toFixed(2)),
      err: Number(err.toFixed(2)),
      pixels: b.pixels,
      depthHitOk,
    })
  }
  const allDepthOk = perMarker.every((p) => p.depthHitOk === null || p.depthHitOk === true)
  return {
    ok: maxErr <= MAX_ERR_PX && allDepthOk,
    maxErr: Number(maxErr.toFixed(3)),
    allDepthOk,
    blobs: blobs.length,
    perMarker,
  }
}

const outDir = resolve(process.argv[2] ?? join(homedir(), '.cache', 'vw-1867', 'check-photograph'))
mkdirSync(outDir, { recursive: true })

// Four distinct cameras looking outward from four sides of a 40 m square high over Valencia Street
// (y = 75 m, > 40 m above every nearby roof) with different headings, pitches, focal lengths, and aspects.
// Pitches keep all five markers (including bottom corners) strictly above the horizon against clean blue sky.
const cameras: Shot[] = [
  { name: 'cam_east_mid', centre: [50990.0, 75.0, 70833.0], heading: 1.57, pitch: 0.52, w: 1280, h: 960, f: 760, depth: true },
  { name: 'cam_south_tele', centre: [50973.0, 75.0, 70855.0], heading: 3.25, pitch: 0.34, w: 1280, h: 720, f: 1080, depth: true },
  { name: 'cam_west_wide', centre: [50950.0, 75.0, 70833.0], heading: 4.82, pitch: 0.65, w: 1280, h: 1024, f: 580, depth: true },
  { name: 'cam_north_resampled', centre: [50973.0, 75.0, 70810.0], heading: 0.18, pitch: 0.42, w: 1280, h: 540, f: 640, forceResample: true, depth: true },
]

// Five markers per camera: centre + four corners at five different depths (6 m to 20 m).
const placements: [u: number, v: number, depthM: number][] = [
  [0.0, 0.0, 9.0],
  [-0.36, -0.34, 6.5],
  [0.35, -0.32, 12.0],
  [-0.34, 0.33, 15.5],
  [0.37, 0.35, 19.5],
]

const camerasWithMarkers: CameraMarkers[] = cameras.map((shot) => ({
  shot,
  markers: placements.map(([u, v, d]) => placeMarkerCell(shot, u, v, d)),
}))

// Verify zero cross-camera marker visibility (every camera sees only its own 5 markers).
for (const a of camerasWithMarkers) {
  for (const b of camerasWithMarkers) {
    if (a === b) continue
    for (const m of b.markers) {
      const [px, py, pd] = projectPoint(a.shot, m.centreMetres)
      if (pd > 0 && px >= -10 && px <= a.shot.w + 10 && py >= -10 && py <= a.shot.h + 10) {
        throw new Error(`Cross-contamination: ${b.shot.name} marker ${m.label} visible in ${a.shot.name}`)
      }
    }
  }
}

// Verify JS projection matches Python world.View.project directly.
verifyAgainstWorldPy(camerasWithMarkers)

// Build one cells table with all 20 single bright marker cells.
const markerRows: number[] = []
for (const { markers } of camerasWithMarkers) {
  for (const m of markers) {
    const [cx, cy, cz] = m.cell
    markerRows.push(cx, cx + 1, cy, cz, MARKER_KIND)
  }
}
const cellsTable = { label: 'geometry-markers', runs: markerRows }

// Negative control: shift `cam_east_mid` sideways by exactly ONE 10 cm cell (0.1 m along `right`).
const eastBasis = cameraBasis(cameras[0].heading, cameras[0].pitch)
const shiftedShot: Shot = {
  ...cameras[0],
  name: 'cam_east_shifted_1cell',
  centre: [
    cameras[0].centre[0] + eastBasis.right[0] * 0.1,
    cameras[0].centre[1] + eastBasis.right[1] * 0.1,
    cameras[0].centre[2] + eastBasis.right[2] * 0.1,
  ],
  depth: false,
}

const allShots = [...cameras, shiftedShot]
const tStart = Date.now()
const results = await photographShots(allShots, {
  outDir,
  cells: cellsTable,
  hour: 14,
})
const totalSec = (Date.now() - tStart) / 1000
const byName = new Map(results.map((r) => [r.name, r]))

let failed = false
console.log(`\nGeometry verification (bar: <= ${MAX_ERR_PX} px at 1280 wide, ${results.length} shots in ${totalSec.toFixed(2)} s):`)
for (const { shot, markers } of camerasWithMarkers) {
  const res = byName.get(shot.name)! // photographShots answers for every shot or throws
  const depthPaths = {
    depth: join(outDir, `${shot.name}.depth`),
    cells: join(outDir, `${shot.name}.cells.bin`),
  }
  const ev = evaluateMarkers(res.pngPath, shot, markers, depthPaths)
  const mode = res.sidecar.projection.mode
  const errsStr = ev.perMarker.map((p) => `${p.err.toFixed(2)}px`).join(', ')
  console.log(
    `  ${ev.ok ? 'ok  ' : 'FAIL'} ${shot.name} (${shot.w}x${shot.h} f=${shot.f} ${mode}): ` +
    `maxErr=${ev.maxErr} px [${errsStr}], depthHit=${ev.allDepthOk}, ` +
    `elapsed=${(res.sidecar.elapsedMs / 1000).toFixed(2)}s`,
  )
  if (!ev.ok) {
    failed = true
    console.error('    details:', JSON.stringify(ev, null, 2))
  }
}

// Negative control: evaluate the 1-cell-shifted render against the UNSHIFTED `cam_east_mid` predictions!
const shiftedRes = byName.get(shiftedShot.name)!
const negEv = evaluateMarkers(shiftedRes.pngPath, cameras[0], camerasWithMarkers[0].markers)
const negFailedAsExpected = !negEv.ok && negEv.maxErr > MAX_ERR_PX
console.log(
  `  ${negFailedAsExpected ? 'ok  ' : 'FAIL'} negative_1cell_shift: ` +
  `unshifted check ${negEv.ok ? 'PASSED (BAD!)' : 'FAILED as required'} ` +
  `(maxErr=${negEv.maxErr} px > ${MAX_ERR_PX} px; markers=[${negEv.perMarker.map((p) => `${p.err.toFixed(2)}px`).join(', ')}])`,
)
if (!negFailedAsExpected) failed = true

if (failed) {
  console.error('\ncheck_photograph: FAILED')
  process.exit(1)
}
console.log('\ncheck_photograph: PASS')
