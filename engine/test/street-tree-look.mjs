// Look & budget gate for realistic PBR SF street trees, palms, branches, and concrete tree wells (#2647, Slice A9).
// Compares default PBR leaf-card + branched mesh trees (`?treeMesh` ON by default) against `?treeMesh=0` voxel crowns
// on Clay St east from Powell (ROUTES.clay) plus real SF palms along Embarcadero, verifies desktop & phone GPU/CPU/triangle
// budgets (including procedural PBR atlas + veil), zero WebGPU validation errors, zero latePipelineCompiles, crown outline
// stair-stepping improvement, under-crown pavement shade parity (<= 5%), and wet-vs-dry foliage shading response.
//
//   node test/street-tree-look.mjs --cpu          pure-JS metric & budget self-tests; no browser, no GPU
//   node test/street-tree-look.mjs [--dist dist-sf [--built | --code <engine folder>]] [--out <dir>] [--size 1280x720]
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INSTANCE_WORDS, TREE_BUDGETS } from '../page/street-trees.ts'
import { TREE_VIEW_BUDGETS } from '../page/street-tree-view.ts'
import { ROUTES } from './play-route.mjs'

/** Hard GPU + CPU + look thresholds enforced by the A9 PBR tree gate (#2647). */
export const STREET_TREE_LOOK_LIMITS = Object.freeze({
  desktop: Object.freeze({
    maxDraws: TREE_VIEW_BUDGETS.desktop.maxDraws,
    maxBufferBytes: TREE_VIEW_BUDGETS.desktop.maxBufferBytes,
    maxGpuLabelBytes: 5_500_000, // buffers + 1.08 MB veil + 2.80 MB 512x512 mipmapped PBR atlas
    maxInViewTriangles: 350_000,
    maxCpuBytes: TREE_BUDGETS.desktop.instances * INSTANCE_WORDS * 4,
  }),
  phone: Object.freeze({
    maxDraws: TREE_VIEW_BUDGETS.phone.maxDraws,
    maxBufferBytes: TREE_VIEW_BUDGETS.phone.maxBufferBytes,
    maxGpuLabelBytes: 1_600_000, // buffers + 0.23 MB veil + 0.70 MB 256x256 mipmapped PBR atlas <= 1.6 MB
    maxInViewTriangles: 32_000,
    maxCpuBytes: TREE_BUDGETS.phone.instances * INSTANCE_WORDS * 4,
  }),
  maxMeshAxisRunShare: 0.65,
  maxPavementShadeRelDiff: 0.05,
  minWetDryFoliageDelta: 3.0,
  minFoliagePixels: 200,
})

// Real SF palm corridor: Harry Bridges Plaza / Embarcadero promenade facing NW along the palm rows.
const EMBARCADERO_PALMS_POSE = Object.freeze({
  x: 53336.0,
  y: NaN,
  z: 66748.0,
  yaw: -0.62,
  pitch: 0.06,
})

const CLAY_START = ROUTES.clay.line[0]
const CLAY_NEXT = ROUTES.clay.line[1]
const CLAY_DX = CLAY_NEXT[0] - CLAY_START[0]
const CLAY_DZ = CLAY_NEXT[1] - CLAY_START[1]
const CLAY_LEN = Math.hypot(CLAY_DX, CLAY_DZ)
const CLAY_DIR_X = CLAY_DX / CLAY_LEN
const CLAY_DIR_Z = CLAY_DZ / CLAY_LEN
const CLAY_YAW = Math.atan2(CLAY_DX, -CLAY_DZ)
const CLAY_YAW_DEG = Math.round((CLAY_YAW * 1800) / Math.PI) / 10

/** Parses `WxH` viewport dimensions with sensible defaults. */
export function parseSize(raw, fallback = [1280, 720]) {
  if (!raw) return fallback
  const m = /^(\d+)x(\d+)$/i.exec(String(raw).trim())
  if (!m) throw new RangeError(`invalid --size ${raw} (expected WxH)`)
  const w = Number(m[1]), h = Number(m[2])
  if (w < 320 || h < 240) throw new RangeError(`--size ${raw} too small`)
  return [w, h]
}

/** Projects a 10 cm world-cell point onto screen pixel coordinates using `engine.view()`. */
export function projectPoint(wx, wy, wz, view, width, height) {
  const dx = wx - view.eye[0], dy = wy - view.eye[1], dz = wz - view.eye[2]
  const depth = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
  if (!(depth > 1)) return null
  const aspect = width / Math.max(1, height)
  const ndcX = (dx * view.right[0] + dy * view.right[1] + dz * view.right[2]) / (depth * view.tanHalf * aspect)
  const ndcY = (dx * view.up[0] + dy * view.up[1] + dz * view.up[2]) / (depth * view.tanHalf)
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    depth,
  }
}

/** Projects a surveyed crown's 3D bounding box to a clamped 2D pixel rect, or null if off-screen / tiny. */
export function projectCrownRect(crown, view, width, height, padPx = 4) {
  const r = Math.max(crown.rx, crown.rz) * 1.15
  const ry = Math.max(crown.ry, 6) * 1.1
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, minD = Infinity, hits = 0
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const p = projectPoint(crown.x + sx * r, crown.y + sy * ry, crown.z + sz * r, view, width, height)
        if (!p) continue
        hits++
        if (p.x < minX) minX = p.x
        if (p.y < minY) minY = p.y
        if (p.x > maxX) maxX = p.x
        if (p.y > maxY) maxY = p.y
        if (p.depth < minD) minD = p.depth
      }
    }
  }
  if (hits < 4) return null
  const x0 = Math.max(0, Math.floor(minX - padPx))
  const y0 = Math.max(0, Math.floor(minY - padPx))
  const x1 = Math.min(width, Math.ceil(maxX + padPx))
  const y1 = Math.min(height, Math.ceil(maxY + padPx))
  if (x1 - x0 < 12 || y1 - y0 < 12) return null
  return { x0, y0, x1, y1, width: x1 - x0, height: y1 - y0, depth: minD, id: crown.id }
}

/** Projects the pavement/road shade patch under a surveyed crown and its sun cast offset. */
export function projectGroundPatch(crown, groundYCells, sunDir, view, width, height) {
  const r = Math.max(crown.rx, crown.rz, 18)
  const heightAboveGround = Math.max(10, crown.y - groundYCells)
  const sunY = Math.max(0.25, sunDir?.[1] ?? 0.7)
  const maxShift = r * 1.8
  const rawShiftX = -((sunDir?.[0] ?? 0) / sunY) * heightAboveGround
  const rawShiftZ = -((sunDir?.[2] ?? 0) / sunY) * heightAboveGround
  const shiftMag = Math.hypot(rawShiftX, rawShiftZ)
  const scale = shiftMag > maxShift ? maxShift / shiftMag : 1
  const cx = crown.x + rawShiftX * scale
  const cz = crown.z + rawShiftZ * scale

  const footPt = projectPoint(crown.x, crown.foot, crown.z, view, width, height)
  const minGroundY = footPt ? Math.floor(footPt.y) : 0
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, hits = 0
  for (const [px, pz] of [
    [crown.x - r * 0.7, crown.z - r * 0.7],
    [crown.x + r * 0.7, crown.z + r * 0.7],
    [cx - r * 0.85, cz - r * 0.85],
    [cx + r * 0.85, cz - r * 0.85],
    [cx - r * 0.85, cz + r * 0.85],
    [cx + r * 0.85, cz + r * 0.85],
  ]) {
    const p = projectPoint(px, groundYCells + 1, pz, view, width, height)
    if (!p) continue
    hits++
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  if (hits < 3) return null
  const x0 = Math.max(0, Math.floor(minX))
  const y0 = Math.max(minGroundY, Math.floor(minY))
  const x1 = Math.min(width, Math.ceil(maxX))
  const y1 = Math.min(height, Math.ceil(maxY))
  if (x1 - x0 < 8 || y1 - y0 < 6) return null
  return { x0, y0, x1, y1 }
}

/** Green-dominant vegetation classifier robust across sunny broadleaf, olive gum, palm fronds, and shaded pine. */
export function isFoliagePixel(r, g, b) {
  return g >= 20 && g > r * 1.03 && g > b * 1.06 && g - 0.5 * (r + b) >= 4
}

/** Builds a binary ROI union mask over the given pixel rectangles. */
function buildRoiMask(w, h, rects) {
  const mask = new Uint8Array(w * h)
  for (const rc of rects) {
    const x0 = Math.max(0, Math.floor(rc.x0)), x1 = Math.min(w, Math.ceil(rc.x1))
    const y0 = Math.max(0, Math.floor(rc.y0)), y1 = Math.min(h, Math.ceil(rc.y1))
    for (let y = y0; y < y1; y++) {
      const row = y * w
      for (let x = x0; x < x1; x++) mask[row + x] = 1
    }
  }
  return mask
}

/**
 * Measures axis-aligned silhouette stair-stepping inside crown ROIs:
 * computes the share of foliage-boundary edges that lie in purely horizontal or purely vertical straight
 * runs of length >= `minRun` pixels. Blocky voxel crowns produce long axis-aligned treads (~0.75-0.98);
 * angled faceted mesh crowns step diagonally and produce short runs (~0.10-0.55).
 */
export function measureCrownStairStep(img, rects, minRun = 4) {
  const { w, h, data } = img
  const step = Math.round(data.length / (w * h))
  const roi = buildRoiMask(w, h, rects)
  const fol = new Uint8Array(w * h)
  let foliagePixels = 0

  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      const idx = row + x
      if (!roi[idx]) continue
      const o = idx * step
      if (isFoliagePixel(data[o], data[o + 1], data[o + 2])) {
        fol[idx] = 1
        foliagePixels++
      }
    }
  }

  let totalEdges = 0
  let longAxisEdges = 0
  let runCount = 0

  // Horizontal silhouette boundaries (top/bottom edges along each scanline).
  for (let y = 1; y < h; y++) {
    const row = y * w
    const prevRow = (y - 1) * w
    let curSign = 0
    let curLen = 0
    const flush = () => {
      if (curLen > 0) {
        totalEdges += curLen
        if (curLen >= minRun) longAxisEdges += curLen
        runCount++
      }
      curSign = 0
      curLen = 0
    }
    for (let x = 0; x < w; x++) {
      if (!roi[row + x] || !roi[prevRow + x]) {
        flush()
        continue
      }
      const diff = fol[row + x] - fol[prevRow + x]
      if (diff === 0) {
        flush()
      } else if (diff === curSign) {
        curLen++
      } else {
        flush()
        curSign = diff
        curLen = 1
      }
    }
    flush()
  }

  // Vertical silhouette boundaries (left/right edges along each column).
  for (let x = 1; x < w; x++) {
    let curSign = 0
    let curLen = 0
    const flush = () => {
      if (curLen > 0) {
        totalEdges += curLen
        if (curLen >= minRun) longAxisEdges += curLen
        runCount++
      }
      curSign = 0
      curLen = 0
    }
    for (let y = 0; y < h; y++) {
      const idx = y * w + x
      if (!roi[idx] || !roi[idx - 1]) {
        flush()
        continue
      }
      const diff = fol[idx] - fol[idx - 1]
      if (diff === 0) {
        flush()
      } else if (diff === curSign) {
        curLen++
      } else {
        flush()
        curSign = diff
        curLen = 1
      }
    }
    flush()
  }

  return {
    foliagePixels,
    totalEdges,
    longAxisEdges,
    axisRunShare: totalEdges > 0 ? longAxisEdges / totalEdges : 1,
    meanRunLen: runCount > 0 ? totalEdges / runCount : 0,
  }
}

/** Compares mean pavement/ground luminance directly under nearby crowns between mesh and voxel frames. */
export function measureUnderCrownShade(meshImg, voxelImg, groundRects) {
  const { w, h } = meshImg
  const stepA = Math.round(meshImg.data.length / (w * h))
  const stepB = Math.round(voxelImg.data.length / (w * h))
  const roi = buildRoiMask(w, h, groundRects)
  let pixels = 0, sumMesh = 0, sumVoxel = 0
  for (let i = 0; i < w * h; i++) {
    if (!roi[i]) continue
    const oa = i * stepA, ob = i * stepB
    const ra = meshImg.data[oa], ga = meshImg.data[oa + 1], ba = meshImg.data[oa + 2]
    const rb = voxelImg.data[ob], gb = voxelImg.data[ob + 1], bb = voxelImg.data[ob + 2]
    // Exclude overlapping leaf pixels and bright sky reflections.
    if (isFoliagePixel(ra, ga, ba) || isFoliagePixel(rb, gb, bb)) continue
    if (Math.min(ra, ga, ba) > 240 || Math.min(rb, gb, bb) > 240) continue
    sumMesh += 0.2126 * ra + 0.7152 * ga + 0.0722 * ba
    sumVoxel += 0.2126 * rb + 0.7152 * gb + 0.0722 * bb
    pixels++
  }
  const meshLum = pixels > 0 ? sumMesh / pixels : 0
  const voxelLum = pixels > 0 ? sumVoxel / pixels : 0
  const absDiff = Math.abs(meshLum - voxelLum)
  const relDiff = absDiff / Math.max(voxelLum, 20)
  return { pixels, meshLum, voxelLum, absDiff, relDiff }
}

/** Measures mean RGB & luminance change on crown foliage pixels between dry (`rain=0`) and wet (`rain=0.85`). */
export function measureWetDryFoliage(dryImg, wetImg, crownRects) {
  const { w, h } = dryImg
  const stepA = Math.round(dryImg.data.length / (w * h))
  const stepB = Math.round(wetImg.data.length / (w * h))
  const roi = buildRoiMask(w, h, crownRects)
  let pixels = 0, sumRgbDiff = 0, sumDryLum = 0, sumWetLum = 0, changed = 0
  for (let i = 0; i < w * h; i++) {
    if (!roi[i]) continue
    const oa = i * stepA, ob = i * stepB
    const ra = dryImg.data[oa], ga = dryImg.data[oa + 1], ba = dryImg.data[oa + 2]
    const rb = wetImg.data[ob], gb = wetImg.data[ob + 1], bb = wetImg.data[ob + 2]
    if (!isFoliagePixel(ra, ga, ba) && !isFoliagePixel(rb, gb, bb)) continue
    const diff = (Math.abs(rb - ra) + Math.abs(gb - ga) + Math.abs(bb - ba)) / 3
    sumRgbDiff += diff
    sumDryLum += 0.2126 * ra + 0.7152 * ga + 0.0722 * ba
    sumWetLum += 0.2126 * rb + 0.7152 * gb + 0.0722 * bb
    if (diff >= 4) changed++
    pixels++
  }
  return {
    pixels,
    meanAbsRgbDelta: pixels > 0 ? sumRgbDiff / pixels : 0,
    dryLum: pixels > 0 ? sumDryLum / pixels : 0,
    wetLum: pixels > 0 ? sumWetLum / pixels : 0,
    changedShare: pixels > 0 ? changed / pixels : 0,
  }
}

/** Validates desktop or phone tree mesh budgets against A9 caps, returning a list of violation strings. */
export function evaluateTreeBudgets(tier, snap) {
  const lim = STREET_TREE_LOOK_LIMITS[tier]
  const errs = []
  if (!snap?.enabled) errs.push(`${tier}: treeMesh must be enabled by default`)
  if (!snap?.view || !snap?.store) {
    errs.push(`${tier}: streetTrees view/store not initialized`)
    return errs
  }
  const { view, store } = snap
  if (view.tier !== tier) errs.push(`${tier}: expected view.tier=${tier}, got ${view.tier}`)
  if (!(view.drawn > 0)) errs.push(`${tier}: expected > 0 drawn tree instances, got ${view.drawn}`)
  if (view.draws > lim.maxDraws) errs.push(`${tier}: draws ${view.draws} > ${lim.maxDraws}`)
  if (view.totalBufferBytes > lim.maxBufferBytes) errs.push(`${tier}: buffer bytes ${view.totalBufferBytes} > ${lim.maxBufferBytes}`)
  const gpuLabelBytes = view.totalBufferBytes + (view.veilBytes ?? 0) + (view.atlasBytes ?? 0)
  if (gpuLabelBytes > lim.maxGpuLabelBytes) errs.push(`${tier}: total GPU label bytes ${gpuLabelBytes} > ${lim.maxGpuLabelBytes}`)
  if (view.inViewTriangles > lim.maxInViewTriangles) errs.push(`${tier}: in-view triangles ${view.inViewTriangles} > ${lim.maxInViewTriangles}`)
  if (store.bytes > lim.maxCpuBytes) errs.push(`${tier}: CPU store bytes ${store.bytes} > ${lim.maxCpuBytes}`)
  return errs
}

/** Picks a deterministic street-level close-up pose along Clay St aimed cleanly at a nearby surveyed crown. */
export function chooseCloseUpPose(crowns, clayGroundAt) {
  // Prefer a crown 5-50 m east along Clay St from Powell so the camera stands safely on the street centerline.
  let chosen = null
  for (const c of crowns) {
    const sx = c.x / 10 - CLAY_START[0]
    const sz = c.z / 10 - CLAY_START[1]
    const along = sx * CLAY_DIR_X + sz * CLAY_DIR_Z
    const across = Math.abs(-sx * CLAY_DIR_Z + sz * CLAY_DIR_X)
    if (along >= 6 && along <= 55 && across <= 18) {
      chosen = { crown: c, along }
      break
    }
  }
  if (!chosen && crowns.length) {
    const c = crowns[0]
    const along = Math.max(0, (c.x / 10 - CLAY_START[0]) * CLAY_DIR_X + (c.z / 10 - CLAY_START[1]) * CLAY_DIR_Z)
    chosen = { crown: c, along }
  }
  if (!chosen) return null
  const { crown, along } = chosen
  const camS = Math.max(0, along - 12)
  const camX = CLAY_START[0] + CLAY_DIR_X * camS
  const camZ = CLAY_START[1] + CLAY_DIR_Z * camS
  const camY = clayGroundAt(camX, camZ) + 1.8
  const dx = crown.x / 10 - camX
  const dy = crown.y / 10 - camY
  const dz = crown.z / 10 - camZ
  const horiz = Math.max(2, Math.hypot(dx, dz))
  const yaw = Math.atan2(dx, -dz)
  const pitch = Math.max(-0.08, Math.min(0.24, Math.atan2(dy, horiz) - 0.06))
  return { crown, pose: { x: camX, y: camY, z: camZ, yaw, pitch } }
}

/** Picks a clear sidewalk-level close-up pose keeping the sloped concrete well, soil/fallen leaves, flared curved trunk, lower 3D scaffold branches, and lower leaf canopy all cleanly in frame. */
export function chooseTrunkWellPose(crowns, clayGroundAt) {
  const base = chooseCloseUpPose(crowns, clayGroundAt)
  if (!base) return null
  const { crown } = base
  const tx = crown.x / 10
  const tz = crown.z / 10
  const sx = tx - CLAY_START[0]
  const sz = tz - CLAY_START[1]
  const along = Math.max(0, sx * CLAY_DIR_X + sz * CLAY_DIR_Z)
  const acrossSigned = -sx * CLAY_DIR_Z + sz * CLAY_DIR_X
  // Stand ~6.8 m uphill along Clay St, shifted slightly toward the tree's sidewalk side so the well isn't occluded by curb/cars.
  const camS = Math.max(0, along - 6.8)
  const sideBias = Math.max(-2.4, Math.min(2.4, acrossSigned * 0.35))
  const camX = CLAY_START[0] + CLAY_DIR_X * camS - CLAY_DIR_Z * sideBias
  const camZ = CLAY_START[1] + CLAY_DIR_Z * camS + CLAY_DIR_X * sideBias
  const camY = clayGroundAt(camX, camZ) + 1.50
  const treeGroundY = clayGroundAt(tx, tz)
  // Aim squarely at mid-trunk (~1.55 m above tree ground) so bottom third frames sidewalk+well+soil+root flare,
  // middle frames curved trunk+lower scaffold boughs, and upper third frames the fine-leaf canopy collar.
  const targetY = treeGroundY + 1.55
  const dx = tx - camX
  const dy = targetY - camY
  const dz = tz - camZ
  const horiz = Math.max(2, Math.hypot(dx, dz))
  const yaw = Math.atan2(dx, -dz)
  const pitch = Math.max(-0.24, Math.min(0.06, Math.atan2(dy, horiz)))
  return { crown, pose: { x: camX, y: camY, z: camZ, yaw, pitch } }
}

/** Deterministic CPU self-tests verifying projection, stair-step silhouette metric, pavement shade, wet/dry delta, and budgets. */
export function runCpuSelfTest() {
  // 1. Projection & rect clamping
  const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }
  const crown = { id: 1, part: 'lobe', form: 'broadleaf', x: 0, y: 40, z: -120, rx: 22, ry: 18, rz: 22, foot: 22, top: 58, dist: 120 }
  const rect = projectCrownRect(crown, view, 320, 180)
  assert.ok(rect && rect.width > 30 && rect.height > 20, 'visible crown projects to non-trivial screen rect')
  assert.equal(projectCrownRect({ ...crown, z: 120 }, view, 320, 180), null, 'crown behind camera returns null')

  const gPatch = projectGroundPatch(crown, 0, [0.3, 0.85, 0.2], view, 320, 180)
  assert.ok(gPatch && gPatch.y0 >= 0 && gPatch.y1 > gPatch.y0, 'under-crown ground patch projects cleanly')

  // 2. Crown silhouette stair-stepping: blocky 10px voxel staircase vs angled faceted polygon crown
  const w = 160, h = 160
  const mkImg = () => ({ w, h, data: new Uint8Array(w * h * 4) })
  const fillBg = (img, r, g, b) => {
    for (let i = 0; i < w * h; i++) {
      img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b; img.data[i * 4 + 3] = 255
    }
  }
  const voxelImg = mkImg(), meshImg = mkImg()
  fillBg(voxelImg, 160, 185, 220)
  fillBg(meshImg, 160, 185, 220)
  // Voxel silhouette: quantized to 10x10 pixel blocks
  for (let y = 0; y < h; y++) {
    const by = Math.floor(y / 10) * 10 + 5
    for (let x = 0; x < w; x++) {
      const bx = Math.floor(x / 10) * 10 + 5
      if (Math.hypot(bx - 80, by - 80) <= 52) {
        const o = (y * w + x) * 4
        voxelImg.data[o] = 56; voxelImg.data[o + 1] = 108; voxelImg.data[o + 2] = 44
      }
    }
  }
  // Faceted mesh silhouette: 14-gon rotated by 0.23 rad (angled facets, minimal axis-aligned edges)
  const poly = Array.from({ length: 14 }, (_, k) => {
    const a = (k / 14) * Math.PI * 2 + 0.23
    const rad = 52 * (0.92 + 0.14 * Math.sin(k * 2.1))
    return [80 + Math.cos(a) * rad, 80 + Math.sin(a) * rad]
  })
  const insidePoly = (px, py) => {
    let inside = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j]
      if (((yi > py) !== (yj > py)) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside
    }
    return inside
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (insidePoly(x + 0.5, y + 0.5)) {
        const o = (y * w + x) * 4
        meshImg.data[o] = 56; meshImg.data[o + 1] = 108; meshImg.data[o + 2] = 44
      }
    }
  }
  const roi = [{ x0: 10, y0: 10, x1: 150, y1: 150 }]
  const voxelStair = measureCrownStairStep(voxelImg, roi)
  const meshStair = measureCrownStairStep(meshImg, roi)
  assert.ok(voxelStair.axisRunShare > 0.85, `voxel silhouette should be strongly axis-aligned (${voxelStair.axisRunShare.toFixed(3)})`)
  assert.ok(meshStair.axisRunShare < 0.35, `faceted mesh silhouette should have low axis-aligned share (${meshStair.axisRunShare.toFixed(3)})`)
  assert.ok(meshStair.axisRunShare < voxelStair.axisRunShare)

  // 3. Under-crown pavement shade parity (<= 5% passes, > 5% fails)
  const shadeA = mkImg(), shadeB = mkImg(), shadeBad = mkImg()
  fillBg(shadeA, 82, 82, 84)
  fillBg(shadeB, 84, 84, 86)
  fillBg(shadeBad, 110, 110, 112)
  const shadeOk = measureUnderCrownShade(shadeA, shadeB, [{ x0: 20, y0: 20, x1: 100, y1: 100 }])
  const shadeFail = measureUnderCrownShade(shadeA, shadeBad, [{ x0: 20, y0: 20, x1: 100, y1: 100 }])
  assert.ok(shadeOk.relDiff <= STREET_TREE_LOOK_LIMITS.maxPavementShadeRelDiff)
  assert.ok(shadeFail.relDiff > STREET_TREE_LOOK_LIMITS.maxPavementShadeRelDiff)

  // 4. Wet vs dry foliage delta
  const wetImg = mkImg()
  fillBg(wetImg, 160, 185, 220)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (insidePoly(x + 0.5, y + 0.5)) {
        const o = (y * w + x) * 4
        // Wet darkening + specular sky sheen lift on upper facets
        const lift = y < 65 ? 16 : -10
        wetImg.data[o] = Math.max(0, 49 + lift)
        wetImg.data[o + 1] = Math.max(0, 95 + lift)
        wetImg.data[o + 2] = Math.max(0, 40 + lift)
      }
    }
  }
  const wetDry = measureWetDryFoliage(meshImg, wetImg, roi)
  assert.ok(wetDry.pixels > STREET_TREE_LOOK_LIMITS.minFoliagePixels)
  assert.ok(wetDry.meanAbsRgbDelta >= STREET_TREE_LOOK_LIMITS.minWetDryFoliageDelta)

  // 5. Budget validator (including procedural PBR atlas + veil bytes)
  assert.deepEqual(
    evaluateTreeBudgets('phone', {
      enabled: true,
      store: { bytes: 98_304 },
      view: {
        tier: 'phone',
        drawn: 420,
        draws: 12,
        totalBufferBytes: 501_000,
        veilBytes: 230_400,
        atlasBytes: 699_048,
        inViewTriangles: 22_400,
      },
    }),
    [],
  )
  const phoneFail = evaluateTreeBudgets('phone', {
    enabled: true,
    store: { bytes: 98_304 },
    view: {
      tier: 'phone',
      drawn: 420,
      draws: 12,
      totalBufferBytes: 750_000,
      veilBytes: 230_400,
      atlasBytes: 699_048,
      inViewTriangles: 36_500,
    },
  })
  assert.ok(phoneFail.length >= 2, 'budget validator catches phone GPU label (>1.6 MB) & in-view triangle overruns')

  // 6. Trunk + concrete tree well close-up framing helper
  const clayCrown = {
    id: 7,
    part: 'lobe',
    form: 'plane',
    x: (CLAY_START[0] + CLAY_DIR_X * 22) * 10,
    y: 450,
    z: (CLAY_START[1] + CLAY_DIR_Z * 22) * 10,
    rx: 26,
    ry: 22,
    rz: 26,
    foot: 418,
    top: 472,
    dist: 220,
  }
  const wellPick = chooseTrunkWellPose([clayCrown], () => 40)
  assert.ok(wellPick && Math.hypot(wellPick.pose.x - CLAY_START[0], wellPick.pose.z - CLAY_START[1]) > 10)

  console.log(
    `street-tree-look (--cpu): ok (voxel axisRun ${(voxelStair.axisRunShare * 100).toFixed(1)}% vs mesh ${(meshStair.axisRunShare * 100).toFixed(1)}%, ` +
    `shade relDiff ${(shadeOk.relDiff * 100).toFixed(2)}%, wet/dry delta ${wetDry.meanAbsRgbDelta.toFixed(1)})`,
  )
}

async function runGpuGate() {
  const { arg, CHROME, has, here, IGPU, launchChrome, shotBuffer, turn } = await import('./kit.mjs')
  const { mirrorPage } = await import('./lib/mirror.mjs')
  const { decodePng } = await import('./sf-towers.mjs')

  const given = arg('dist', process.env.ENGINE_SF_DIST ?? 'dist-sf')
  const dist = isAbsolute(given) ? given : resolve(here, given)
  const outDir = arg('out', arg('png', ''))
  const [desktopW, desktopH] = parseSize(arg('size', '1280x720'))

  if (!existsSync(join(dist, 'sf', 'index.html'))) {
    console.error(`nothing was read: ${join(dist, 'sf', 'index.html')} is missing (build SF: node sf/build.mjs --fast --out <dir>, and pass --dist <dir>)`)
    process.exit(1)
  }
  if (outDir) mkdirSync(outDir, { recursive: true })

  const failures = []
  const check = (ok, what) => {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
    if (!ok) failures.push(what)
  }

  const back = await turn()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
  const browser = await launchChrome({ ...CHROME })
  const site = has('built')
    ? await (await import('../player/serve.mjs')).plain(dist, '127.0.0.1')
    : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))

  const baseQuery = `at=${CLAY_START[0]},120,${CLAY_START[1]}&look=${CLAY_YAW_DEG},0&walk=1&first=0&arrival=0&intro=0&hour=13.5&rain=0&cars=0&people=0&scale=1`

  const openSession = async ({ query, viewport, isMobile = false, setup = 'ultra', expectMesh = true }) => {
    const context = await browser.newContext({
      viewport,
      isMobile,
      hasTouch: isMobile,
      bypassCSP: true,
    })
    if (!IGPU) await mirrorPage(context)
    await context.addInitScript((resolutionSetup) => {
      localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: resolutionSetup, autoDetect: false }))
      globalThis.__streetTreeGpuErrors = []
      const adapterProto = globalThis.GPUAdapter?.prototype
      if (adapterProto?.requestDevice && !adapterProto.__streetTreeWrapped) {
        const orig = adapterProto.requestDevice
        adapterProto.__streetTreeWrapped = true
        adapterProto.requestDevice = async function (...args) {
          const dev = await orig.apply(this, args)
          dev.addEventListener('uncapturederror', (ev) => {
            globalThis.__streetTreeGpuErrors.push(String(ev.error?.message ?? ev.error ?? 'uncaptured WebGPU error'))
          })
          return dev
        }
      }
    }, setup)

    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) pageErrors.push(m.text())
    })

    await page.goto(`${site.url}/sf/index.html?${query}`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 200_000 })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Resume' && b.offsetParent)
      btn?.click()
      const e = globalThis.engine
      e.me?.walk?.(false)
      for (const part of ['hero', 'heroAux', 'pieces', 'husk', 'wheels', 'under']) e.off.add(part)
    })

    const settle = async (ms = 2000) => {
      await page.waitForFunction(() => {
        const e = globalThis.engine, s = e.world.stats
        return s.wanted === 0 && s.stale === 0 && e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0
      }, null, { timeout: 90_000, polling: 250 }).catch(() => {})
      if (expectMesh) {
        await page.waitForFunction(() => (globalThis.engine.streetTrees?.()?.view?.drawn ?? 0) > 0, null, { timeout: 45_000, polling: 200 }).catch(() => {})
      }
      await page.waitForTimeout(ms)
    }

    const setPose = async (pose, env = null) => {
      await page.evaluate(({ p, eState }) => {
        const e = globalThis.engine
        e.me?.walk?.(false)
        const y = Number.isFinite(p.y) ? p.y : e.ground(p.x, p.z) + 2.0
        Object.assign(e.pose, { x: p.x, y, z: p.z, yaw: p.yaw, pitch: p.pitch })
        if (eState) {
          if (eState.hour !== undefined) e.hour = eState.hour
          if (eState.rain !== undefined) e.rain = eState.rain
          e.march?.invalidateEnvProbe?.()
        }
      }, { p: pose, eState: env })
    }

    const shoot = async (name) => {
      const buf = await shotBuffer(page, { requireCanvas: true })
      if (outDir) writeFileSync(join(outDir, `${name}.png`), buf)
      return decodePng(buf)
    }

    const collectErrors = async () => {
      const gpuErrors = await page.evaluate(() => globalThis.__streetTreeGpuErrors ?? [])
      return { pageErrors, gpuErrors }
    }

    return { context, page, settle, setPose, shoot, collectErrors }
  }

  try {
    const clayPose = { x: CLAY_START[0], y: NaN, z: CLAY_START[1], yaw: CLAY_YAW, pitch: -0.02 }

    // ── Pass 1: Desktop default (`?treeMesh` omitted — must be ON by default!) ──
    const meshSess = await openSession({
      query: baseQuery,
      viewport: { width: desktopW, height: desktopH },
      setup: 'ultra',
      expectMesh: true,
    })
    let desktopSnap, desktopPipelines, clayView, claySun, clayCrowns, clayGrounds, closePick, closeView, closeSun, closeCrowns, closeGrounds
    let clayDryMesh, clayWetDuskMesh, closeDryMesh, closeWetMesh, trunkWellMesh, palmCorridorMesh
    let claySpeciesCounts = {}, palmSpeciesCounts = {}, palmSnap = null
    try {
      await meshSess.setPose(clayPose, { hour: 13.5, rain: 0 })
      await meshSess.settle(2500)
      const info = await meshSess.page.evaluate(() => {
        const e = globalThis.engine
        const st = e.streetTrees()
        const crowns = st.nearCrowns(60)
        const grounds = crowns.map((c) => e.ground(c.x / 10, c.z / 10) * 10)
        return {
          st,
          pipelines: e.pipelines,
          view: e.view(),
          sun: [...e.march.sun.s],
          crowns,
          grounds,
        }
      })
      desktopSnap = info.st
      desktopPipelines = info.pipelines
      clayView = info.view
      claySun = info.sun
      clayCrowns = info.crowns
      clayGrounds = info.grounds
      for (const c of clayCrowns) claySpeciesCounts[c.form] = (claySpeciesCounts[c.form] ?? 0) + 1
      clayDryMesh = await meshSess.shoot('clay-day-dry-mesh')

      // Pick deterministic close-up pose on Clay St for an under-crown look & wet-vs-dry foliage check.
      const groundMap = new Map()
      const groundLookup = await meshSess.page.evaluate((crowns) => {
        const e = globalThis.engine
        const start = [51984.6, 66892.3], next = [52128.9, 66868.4]
        const dx = next[0] - start[0], dz = next[1] - start[1], len = Math.hypot(dx, dz)
        const out = []
        for (const c of crowns) {
          const along = Math.max(0, ((c.x / 10 - start[0]) * dx + (c.z / 10 - start[1]) * dz) / len - 12)
          const cx = start[0] + (dx / len) * along, cz = start[1] + (dz / len) * along
          out.push([`${cx.toFixed(2)},${cz.toFixed(2)}`, e.ground(cx, cz)])
        }
        return out
      }, clayCrowns)
      for (const [k, g] of groundLookup) groundMap.set(k, g)
      closePick = chooseCloseUpPose(clayCrowns, (cx, cz) => groundMap.get(`${cx.toFixed(2)},${cz.toFixed(2)}`) ?? 40)
      if (!closePick) {
        // Fallback: step 20 m down Clay St looking slightly up toward the tree line
        const fallbackY = await meshSess.page.evaluate(([x, z]) => globalThis.engine.ground(x, z) + 1.8, [CLAY_START[0] + CLAY_DIR_X * 20, CLAY_START[1] + CLAY_DIR_Z * 20])
        closePick = {
          crown: clayCrowns[0] ?? null,
          pose: { x: CLAY_START[0] + CLAY_DIR_X * 20, y: fallbackY, z: CLAY_START[1] + CLAY_DIR_Z * 20, yaw: CLAY_YAW, pitch: 0.08 },
        }
      }

      await meshSess.setPose(closePick.pose, { hour: 13.5, rain: 0 })
      await meshSess.settle(2000)
      const closeInfo = await meshSess.page.evaluate(() => {
        const e = globalThis.engine
        const st = e.streetTrees()
        const crowns = st.nearCrowns(45)
        const grounds = crowns.map((c) => e.ground(c.x / 10, c.z / 10) * 10)
        return { view: e.view(), sun: [...e.march.sun.s], crowns, grounds }
      })
      closeView = closeInfo.view
      closeSun = closeInfo.sun
      closeCrowns = closeInfo.crowns
      closeGrounds = closeInfo.grounds
      closeDryMesh = await meshSess.shoot('closeup-crown-dry-mesh')

      // Wet foliage at identical hour & pose (rain 0 -> 0.85)
      await meshSess.setPose(closePick.pose, { hour: 13.5, rain: 0.85 })
      await meshSess.settle(2500)
      closeWetMesh = await meshSess.shoot('closeup-crown-wet-mesh')

      // Close-up of sloped concrete tree well, soil & fallen leaves, flared curved trunk, lower 3D scaffold branches & canopy on Clay St
      const trunkWellPick = chooseTrunkWellPose(
        clayCrowns,
        (cx, cz) => groundMap.get(`${cx.toFixed(2)},${cz.toFixed(2)}`) ?? (closePick.pose.y - 1.8),
      )
      if (trunkWellPick) {
        const { wellCamY, treeGroundY } = await meshSess.page.evaluate(([cx, cz, tx, tz]) => ({
          wellCamY: globalThis.engine.ground(cx, cz) + 1.50,
          treeGroundY: globalThis.engine.ground(tx, tz),
        }), [trunkWellPick.pose.x, trunkWellPick.pose.z, trunkWellPick.crown.x / 10, trunkWellPick.crown.z / 10])
        const dxW = trunkWellPick.crown.x / 10 - trunkWellPick.pose.x
        const dzW = trunkWellPick.crown.z / 10 - trunkWellPick.pose.z
        const exactPitch = Math.max(-0.26, Math.min(0.06, Math.atan2(treeGroundY + 1.55 - wellCamY, Math.max(2, Math.hypot(dxW, dzW)))))
        await meshSess.setPose({ ...trunkWellPick.pose, y: wellCamY, pitch: exactPitch }, { hour: 13.5, rain: 0 })
        await meshSess.settle(2000)
        trunkWellMesh = await meshSess.shoot('closeup-trunk-well-mesh')
      }

      // Wet dusk street look on Clay & Powell
      await meshSess.setPose(clayPose, { hour: 18.8, rain: 0.85 })
      await meshSess.settle(3000)
      clayWetDuskMesh = await meshSess.shoot('clay-wet-dusk-mesh')

      // Real SF palm corridor look (Embarcadero / Harry Bridges Plaza) to verify broadleaf + palm species rendering
      await meshSess.setPose(EMBARCADERO_PALMS_POSE, { hour: 13.5, rain: 0 })
      await meshSess.settle(3000)
      const palmInfo = await meshSess.page.evaluate(() => {
        const e = globalThis.engine
        const st = e.streetTrees()
        return { st, crowns: st.nearCrowns(100) }
      })
      palmSnap = palmInfo.st
      for (const c of palmInfo.crowns) palmSpeciesCounts[c.form] = (palmSpeciesCounts[c.form] ?? 0) + 1
      palmCorridorMesh = await meshSess.shoot('embarcadero-palms-mesh')

      const desktopErrs = await meshSess.collectErrors()
      const budgetErrs = evaluateTreeBudgets('desktop', desktopSnap)
      const desktopGpuMb = (
        ((desktopSnap.view?.totalBufferBytes ?? 0) + (desktopSnap.view?.veilBytes ?? 0) + (desktopSnap.view?.atlasBytes ?? 0)) / 1e6
      ).toFixed(2)
      check(budgetErrs.length === 0, `desktop default treeMesh ON & within budgets (${desktopSnap.view?.drawn ?? 0} inst, ${desktopSnap.view?.draws ?? 0} draws, ${desktopSnap.view?.inViewTriangles ?? 0} in-view tris, ${desktopGpuMb} MB GPU labels incl. atlas+veil)${budgetErrs.length ? ` — ${budgetErrs.join('; ')}` : ''}`)
      const palmCount = (palmSpeciesCounts.fan ?? 0) + (palmSpeciesCounts.feather ?? 0)
      check(
        (palmSnap?.view?.drawn ?? 0) > 0 && palmCount > 0,
        `SF species check: Embarcadero palm corridor renders real palms (${palmCount} palm crowns near camera: fan=${palmSpeciesCounts.fan ?? 0}, feather=${palmSpeciesCounts.feather ?? 0}; Clay forms=${JSON.stringify(claySpeciesCounts)})`,
      )
      check((desktopPipelines?.latePipelineCompiles ?? -1) === 0, `desktop zero latePipelineCompiles (got ${desktopPipelines?.latePipelineCompiles})`)
      check(desktopErrs.gpuErrors.length === 0, `desktop zero WebGPU validation errors${desktopErrs.gpuErrors.length ? ` (${desktopErrs.gpuErrors.join('; ').slice(0, 300)})` : ''}`)
      check(desktopErrs.pageErrors.length === 0, `desktop zero page errors${desktopErrs.pageErrors.length ? ` (${desktopErrs.pageErrors.join('; ').slice(0, 300)})` : ''}`)
    } finally {
      await meshSess.context.close().catch(() => {})
    }

    // ── Pass 2: Desktop `?treeMesh=0` voxel comparator ──
    const voxelSess = await openSession({
      query: `${baseQuery}&treeMesh=0`,
      viewport: { width: desktopW, height: desktopH },
      setup: 'ultra',
      expectMesh: false,
    })
    let clayDryVoxel, clayWetDuskVoxel, closeDryVoxel
    try {
      await voxelSess.setPose(clayPose, { hour: 13.5, rain: 0 })
      await voxelSess.settle(2500)
      const voxelSnap = await voxelSess.page.evaluate(() => globalThis.engine.streetTrees())
      check(voxelSnap.enabled === false && voxelSnap.view === null, '`?treeMesh=0` cleanly disables mesh trees for A/B comparison')
      clayDryVoxel = await voxelSess.shoot('clay-day-dry-voxel')

      await voxelSess.setPose(closePick.pose, { hour: 13.5, rain: 0 })
      await voxelSess.settle(2000)
      closeDryVoxel = await voxelSess.shoot('closeup-crown-dry-voxel')

      await voxelSess.setPose(clayPose, { hour: 18.8, rain: 0.85 })
      await voxelSess.settle(3000)
      clayWetDuskVoxel = await voxelSess.shoot('clay-wet-dusk-voxel')
    } finally {
      await voxelSess.context.close().catch(() => {})
    }

    // ── Pass 3: Phone default (`?tier=phone`, `?treeMesh` omitted — must be ON by default & within phone caps!) ──
    const phoneSess = await openSession({
      query: `${baseQuery}&tier=phone`,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      setup: 'low',
      expectMesh: true,
    })
    let phoneSnap, phonePipelines
    try {
      await phoneSess.setPose(clayPose, { hour: 13.5, rain: 0 })
      await phoneSess.settle(2500)
      const pInfo = await phoneSess.page.evaluate(() => ({
        st: globalThis.engine.streetTrees(),
        pipelines: globalThis.engine.pipelines,
      }))
      phoneSnap = pInfo.st
      phonePipelines = pInfo.pipelines
      const phoneErrs = await phoneSess.collectErrors()
      const phoneBudgetErrs = evaluateTreeBudgets('phone', phoneSnap)
      const phoneGpuKb = (
        ((phoneSnap.view?.totalBufferBytes ?? 0) + (phoneSnap.view?.veilBytes ?? 0) + (phoneSnap.view?.atlasBytes ?? 0)) / 1024
      ).toFixed(1)
      check(phoneBudgetErrs.length === 0, `phone default treeMesh ON & within budgets (${phoneSnap.view?.drawn ?? 0} inst, ${phoneSnap.view?.draws ?? 0} draws, ${phoneSnap.view?.inViewTriangles ?? 0} in-view tris <= 32k, ${phoneGpuKb} KB GPU labels <= 1600 KB)${phoneBudgetErrs.length ? ` — ${phoneBudgetErrs.join('; ')}` : ''}`)
      check((phonePipelines?.latePipelineCompiles ?? -1) === 0, `phone zero latePipelineCompiles (got ${phonePipelines?.latePipelineCompiles})`)
      check(phoneErrs.gpuErrors.length === 0, `phone zero WebGPU validation errors${phoneErrs.gpuErrors.length ? ` (${phoneErrs.gpuErrors.join('; ').slice(0, 300)})` : ''}`)
      check(phoneErrs.pageErrors.length === 0, `phone zero page errors${phoneErrs.pageErrors.length ? ` (${phoneErrs.pageErrors.join('; ').slice(0, 300)})` : ''}`)
    } finally {
      await phoneSess.context.close().catch(() => {})
    }

    // ── Image & Look Gates ──
    const clayCrownRects = clayCrowns.map((c) => projectCrownRect(c, clayView, desktopW, desktopH)).filter(Boolean)
    const closeCrownRects = closeCrowns.map((c) => projectCrownRect(c, closeView, desktopW, desktopH)).filter(Boolean)
    const activeCrownRects = closeCrownRects.length ? closeCrownRects : [{ x0: Math.round(desktopW * 0.15), y0: 0, x1: Math.round(desktopW * 0.85), y1: Math.round(desktopH * 0.72) }]

    const closeMeshStair = measureCrownStairStep(closeDryMesh, activeCrownRects)
    const closeVoxelStair = measureCrownStairStep(closeDryVoxel, activeCrownRects)
    const clayMeshStair = clayCrownRects.length ? measureCrownStairStep(clayDryMesh, clayCrownRects) : null
    const clayVoxelStair = clayCrownRects.length ? measureCrownStairStep(clayDryVoxel, clayCrownRects) : null
    check(
      closeMeshStair.foliagePixels >= STREET_TREE_LOOK_LIMITS.minFoliagePixels &&
      closeMeshStair.axisRunShare < closeVoxelStair.axisRunShare &&
      closeMeshStair.axisRunShare <= STREET_TREE_LOOK_LIMITS.maxMeshAxisRunShare,
      `crown silhouette stair-stepping improves over voxels (close-up axisRunShare ${(closeMeshStair.axisRunShare * 100).toFixed(1)}% vs voxel ${(closeVoxelStair.axisRunShare * 100).toFixed(1)}%, foliage ${closeMeshStair.foliagePixels} px)`,
    )

    const closeGroundRects = closeCrowns.map((c, idx) => projectGroundPatch(c, closeGrounds[idx], closeSun, closeView, desktopW, desktopH)).filter(Boolean)
    const clayGroundRects = clayCrowns.map((c, idx) => projectGroundPatch(c, clayGrounds[idx], claySun, clayView, desktopW, desktopH)).filter(Boolean)
    const shadeClose = closeGroundRects.length ? measureUnderCrownShade(closeDryMesh, closeDryVoxel, closeGroundRects) : { pixels: 0, relDiff: 1, meshLum: 0, voxelLum: 0 }
    const shadeClay = clayGroundRects.length ? measureUnderCrownShade(clayDryMesh, clayDryVoxel, clayGroundRects) : { pixels: 0, relDiff: 1, meshLum: 0, voxelLum: 0 }
    const shade = shadeClose.pixels >= 100 ? shadeClose : shadeClay
    check(
      shade.pixels >= 60 && shade.relDiff <= STREET_TREE_LOOK_LIMITS.maxPavementShadeRelDiff,
      `under-crown pavement shade stays within 5% of voxel reference (mesh ${shade.meshLum.toFixed(1)} vs voxel ${shade.voxelLum.toFixed(1)}, relDiff ${(shade.relDiff * 100).toFixed(2)}%, ${shade.pixels} px)`,
    )

    const wetDry = measureWetDryFoliage(closeDryMesh, closeWetMesh, activeCrownRects)
    check(
      wetDry.pixels >= STREET_TREE_LOOK_LIMITS.minFoliagePixels &&
      wetDry.meanAbsRgbDelta >= STREET_TREE_LOOK_LIMITS.minWetDryFoliageDelta,
      `wet vs dry rain response measurable on foliage (meanAbsRgbDelta ${wetDry.meanAbsRgbDelta.toFixed(2)}, dryLum ${wetDry.dryLum.toFixed(1)} -> wetLum ${wetDry.wetLum.toFixed(1)}, ${(wetDry.changedShare * 100).toFixed(1)}% changed over ${wetDry.pixels} px)`,
    )

    if (outDir) {
      const summary = {
        desktop: { snap: desktopSnap, latePipelineCompiles: desktopPipelines?.latePipelineCompiles ?? null },
        phone: { snap: phoneSnap, latePipelineCompiles: phonePipelines?.latePipelineCompiles ?? null },
        species: { clay: claySpeciesCounts, embarcadero: palmSpeciesCounts },
        stairStep: { closeMesh: closeMeshStair, closeVoxel: closeVoxelStair, clayMesh: clayMeshStair, clayVoxel: clayVoxelStair },
        underCrownShade: { close: shadeClose, clay: shadeClay },
        wetDryFoliage: wetDry,
        images: [
          'clay-day-dry-mesh.png',
          'clay-day-dry-voxel.png',
          'clay-wet-dusk-mesh.png',
          'clay-wet-dusk-voxel.png',
          'closeup-crown-dry-mesh.png',
          'closeup-crown-dry-voxel.png',
          'closeup-crown-wet-mesh.png',
          ...(trunkWellMesh ? ['closeup-trunk-well-mesh.png'] : []),
          ...(palmCorridorMesh ? ['embarcadero-palms-mesh.png'] : []),
        ],
        wetDuskCaptured: Boolean(clayWetDuskMesh && clayWetDuskVoxel),
      }
      writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
    }
  } catch (e) {
    check(false, `street-tree-look: ${String(e?.stack ?? e).slice(0, 500)}`)
  } finally {
    await browser.close().catch(() => {})
    site.stop?.()
    back()
  }

  console.log(failures.length ? `street-tree-look: FAILED (${failures.length})` : 'street-tree-look: ok')
  process.exit(failures.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--cpu')) {
    runCpuSelfTest()
  } else {
    await runGpuGate()
  }
}
