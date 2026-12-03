// Mesh-to-engine true-surface car baker (#262).
//
// Takes a textured or untextured GLB car mesh and turns it into a complete, playable SF-library vehicle:
//   - Rust/Wasm true-surface bake (`page/fine-core.ts` `wasmBakeMesh`): exact Akenine-Moller watertight rasterization,
//     closest-point SDF + angle-weighted pseudo-normals with crease splitting, midpoint-normal bilateral fairing,
//     Lipschitz anti-fold ease, and packed 32-bit smooth corner words (`looks[0].surface`).
//   - Zero-error 5-view orthographic rasterization (`wasmBakeRasterViews`) of the GLB's own baseColor + PBR
//     metallicRoughness textures (or an external `--sheet` + `--mats` pair for untextured geometry GLBs).
//   - Material classification & detail atlas (`DETAIL_SIZE = [1416, 1040]`, matching `page/pieces.ts` `detailAt`):
//     alpha = 0 on body paint (real-time WebGPU clear coat & repaints) with thin shut-line seams, see-through tinted
//     GLASS with black frit band (swallowing any painted-on fake steering wheel), crisp LAMP lenses, fringe-de-bled
//     trim/grilles/badges, and dark ARCH wheel-well lining.
//   - Standard engine parts: recessed wheel wells + 4-foot motor + 3D `wheels.ts` (`WheelLook`), hollowed lined shell
//     (`hollowShell`), real `per = 8` interior cabin (`sf/cabin.mjs`), coarse physics body (`per = 1`), LODs
//     (`per = 2, 1`), and colour repaint variants.
//
// CLI:
//   node sf/bake-mesh.mjs --glb <file.glb> --out <lib-dir> --id <id> --name "<name>" \
//     [--long 184] [--tall 0.307] [--wide 0.435] [--cabin saloon|suv] [--flip-front] \
//     [--sheet <sheet.png> --mats <materials.png>] [--colours white,black,red,navy,silver] [--no-badges]

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { coarser, outsideAir, sealLeaks } from '../page/car-sculpt.ts'
import { encodeSurface } from '../page/fine.ts'
import { wasmBakeMesh, wasmBakeRasterViews } from '../page/fine-core.ts'
import { palette } from '../page/march.ts'
import { brandForCar, loadBadge, stampAtlasBadge } from './badges.mjs'
import { cabinOf } from './cabin.mjs'
import { buildMechanicalInterior } from './chassis.mjs'
import { DETAIL_SIZE, detailOf, readPng, writePng } from './detail.mjs'
import { HANDLING } from './fleet.mjs'
import { clipInteriorToShell, fillPockets, hollowShell, lightOf, paintOf } from './sculpt-cars.mjs'

const T = 4
const SLOTS = {
  right: [0, 0, 1024, 320],
  left: [0, 328, 1024, 320],
  top: [0, 656, 1024, 384],
  front: [1032, 0, 384, 320],
  rear: [1032, 328, 384, 320],
}
const LAMPS = [1032, 656]
const VIEW_NAMES = ['right', 'left', 'top', 'front', 'rear']

// Material classes (matching sf/detail.mjs)
export const PAINT = 0, GLASS = 1, TRIM = 2, METAL = 3, LAMP = 4, BADGE = 5, RUBBER = 6, WHEEL = 7, NONE = 255
const SEAM = [12, 12, 14], ARCH = [14, 14, 16], PANE = [9, 10, 12], CLEAR = [34, 50, 58]
const BAND = 7, BAND_EDGE = 1.5
const SEAM_LONG = 24, SEAM_WIDE = 6

const MAT_PLASTER = 9, MAT_GLASS = 11, MAT_STEEL = 12, MAT_ROOFING = 14, MAT_LAMP = 15

const COLOURS = {
  white: (g) => 1 + Math.max(0, Math.min(14, g - 7)),
  silver: (g) => 1 + Math.max(0, Math.min(14, g - 3)),
  black: (g) => 1 + Math.min(14, g + 4),
  red: (g) => 16 + 0 * 10 + (g < 5 ? 3 : g < 9 ? 4 : g < 11 ? 5 : 6),
  navy: (g) => 16 + 16 * 10 + (g < 4 ? 5 : 6),
  green: (g) => 16 + 9 * 10 + (g < 4 ? 8 : 9),
  beige: (g) => 16 + 3 * 10 + (g < 4 ? 0 : g < 9 ? 7 : 8),
  blue: (g) => 16 + 15 * 10 + (g < 5 ? 3 : g < 9 ? 4 : 5),
  taxi: (g) => 16 + 4 * 10 + (g < 9 ? 4 : 5),
}

export const WHEEL_PRESETS = {
  saloon: { spokes: 10, swept: 0.4, wide: 0.085, rim: [0.76, 0.77, 0.8], caliper: [0.66, 0.07, 0.05], cap: [0.16, 0.16, 0.17], size: 0.72 },
  suv: { spokes: 5, paired: true, rim: [0.66, 0.68, 0.72], caliper: [0.22, 0.23, 0.26], cap: [0.58, 0.12, 0.16], size: 0.72 },
}

// ── Zero-dependency GLB v2 reader ──

function mat4Mul(a, b) {
  const o = new Float64Array(16)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3]
    }
  }
  return o
}

function nodeMatrix(n) {
  if (n.matrix && n.matrix.length === 16) return Float64Array.from(n.matrix)
  const [tx, ty, tz] = n.translation ?? [0, 0, 0]
  const [qx, qy, qz, qw] = n.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = n.scale ?? [1, 1, 1]
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz
  const xx = qx * x2, xy = qx * y2, xz = qx * z2
  const yy = qy * y2, yz = qy * z2, zz = qz * z2
  const wx = qw * x2, wy = qw * y2, wz = qw * z2
  return Float64Array.from([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ])
}

/**
 * Parses a binary glTF 2.0 (`.glb`) buffer with zero dependencies.
 * Applies full node hierarchy transforms (matrix/TRS, with negative-determinant winding correction)
 * and decodes embedded PNG `baseColorTexture` and `metallicRoughnessTexture` images.
 */
export function readGlb(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (buf.length < 20) throw new Error('GLB file is too short')
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a valid GLB (bad magic)')
  const version = dv.getUint32(4, true)
  if (version !== 2) throw new Error(`unsupported GLB version ${version} (expected 2)`)

  let off = 12, json = null, bin = null
  while (off + 8 <= buf.length) {
    const len = dv.getUint32(off, true)
    const type = dv.getUint32(off + 4, true)
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk))
    else if (type === 0x004e4942) bin = chunk
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB is missing JSON or BIN chunk')

  const dvBin = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const getViewBytes = (bvIdx) => {
    const bv = json.bufferViews[bvIdx]
    const start = bv.byteOffset ?? 0
    return bin.subarray(start, start + bv.byteLength)
  }
  const readAccessor = (accIdx, wantFloat = false) => {
    const acc = json.accessors[accIdx]
    const bv = json.bufferViews[acc.bufferView]
    const nComp = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type]
    const compBytes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[acc.componentType]
    if (!nComp || !compBytes) throw new Error(`unsupported accessor type ${acc.type}/${acc.componentType}`)
    const stride = bv.byteStride || (nComp * compBytes)
    const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const norm = !!acc.normalized
    const out = wantFloat || acc.componentType === 5126
      ? new Float32Array(acc.count * nComp)
      : new Uint32Array(acc.count * nComp)
    for (let i = 0; i < acc.count; i++) {
      const p = base + i * stride
      for (let c = 0; c < nComp; c++) {
        const q = p + c * compBytes
        let v = 0
        switch (acc.componentType) {
          case 5126: v = dvBin.getFloat32(q, true); break
          case 5125: v = dvBin.getUint32(q, true); break
          case 5123: v = dvBin.getUint16(q, true); if (norm) v /= 65535; break
          case 5122: v = dvBin.getInt16(q, true); if (norm) v = Math.max(-1, v / 32767); break
          case 5121: v = dvBin.getUint8(q); if (norm) v /= 255; break
          case 5120: v = dvBin.getInt8(q); if (norm) v = Math.max(-1, v / 127); break
        }
        out[i * nComp + c] = v
      }
    }
    return out
  }

  const ID = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  const verts = [], uvs = [], indices = []
  let vBase = 0, primMatIdx = -1

  const visit = (nodeIdx, parentM) => {
    const n = json.nodes[nodeIdx]
    const m = mat4Mul(parentM, nodeMatrix(n))
    const det =
      m[0] * (m[5] * m[10] - m[9] * m[6]) -
      m[4] * (m[1] * m[10] - m[9] * m[2]) +
      m[8] * (m[1] * m[6] - m[5] * m[2])
    if (n.mesh !== undefined) {
      for (const prim of json.meshes[n.mesh].primitives) {
        if ((prim.mode ?? 4) !== 4) continue
        if (prim.attributes?.POSITION === undefined) continue
        if (primMatIdx < 0 && prim.material !== undefined) primMatIdx = prim.material
        const pos = readAccessor(prim.attributes.POSITION, true)
        const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(prim.attributes.TEXCOORD_0, true) : null
        const idx = prim.indices !== undefined ? readAccessor(prim.indices, false) : null
        const vc = pos.length / 3
        for (let i = 0; i < vc; i++) {
          const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
          verts.push(
            m[0] * x + m[4] * y + m[8] * z + m[12],
            m[1] * x + m[5] * y + m[9] * z + m[13],
            m[2] * x + m[6] * y + m[10] * z + m[14],
          )
        }
        if (uv) for (let i = 0; i < vc * 2; i++) uvs.push(uv[i])
        else for (let i = 0; i < vc * 2; i++) uvs.push(0)
        if (idx) {
          for (let i = 0; i + 2 < idx.length; i += 3) {
            if (det < 0) indices.push(idx[i] + vBase, idx[i + 2] + vBase, idx[i + 1] + vBase)
            else indices.push(idx[i] + vBase, idx[i + 1] + vBase, idx[i + 2] + vBase)
          }
        } else {
          for (let i = 0; i + 2 < vc; i += 3) {
            if (det < 0) indices.push(i + vBase, i + 2 + vBase, i + 1 + vBase)
            else indices.push(i + vBase, i + 1 + vBase, i + 2 + vBase)
          }
        }
        vBase += vc
      }
    }
    for (const ch of n.children ?? []) visit(ch, m)
  }

  const scene = json.scenes?.[json.scene ?? 0]
  if (scene?.nodes?.length) {
    for (const r of scene.nodes) visit(r, ID)
  } else if (json.nodes?.length) {
    for (let i = 0; i < json.nodes.length; i++) visit(i, ID)
  }

  const loadTex = (texInfo) => {
    if (!texInfo) return null
    const tex = json.textures?.[texInfo.index]
    const img = tex ? json.images?.[tex.source] : null
    if (!img || img.bufferView === undefined) return null
    if (img.mimeType === 'image/png') return readPng(getViewBytes(img.bufferView))
    return null
  }
  const mat = json.materials?.[primMatIdx >= 0 ? primMatIdx : 0]?.pbrMetallicRoughness
  return {
    verts: Float32Array.from(verts),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    baseTex: loadTex(mat?.baseColorTexture),
    mrTex: loadTex(mat?.metallicRoughnessTexture),
  }
}

// ── Palette colour matching ──

let cachedPaletteSrgb = null
function paletteSrgb() {
  if (cachedPaletteSrgb) return cachedPaletteSrgb
  const lin = palette()
  const out = new Float32Array(256 * 3)
  for (let i = 1; i < 256; i++) {
    out[i * 3] = Math.pow(Math.max(0, lin[i * 4]), 1 / 2.2) * 255
    out[i * 3 + 1] = Math.pow(Math.max(0, lin[i * 4 + 1]), 1 / 2.2) * 255
    out[i * 3 + 2] = Math.pow(Math.max(0, lin[i * 4 + 2]), 1 / 2.2) * 255
  }
  cachedPaletteSrgb = out
  return out
}

/** Finds the closest engine palette colour index (1..255) for an sRGB triple [r, g, b]. */
export function matchPaletteColour([r, g, b]) {
  const pal = paletteSrgb()
  const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / Math.max(1, Math.max(r, g, b))
  let best = 8, bestD = Infinity
  for (let i = 1; i < 256; i++) {
    // Keep neutral paints in the grey ramp (1..15) so `paintOf` recognizes grey cars cleanly.
    if (sat < 0.14 && i >= 16) continue
    if (sat >= 0.22 && i < 16) continue
    const dr = pal[i * 3] - r, dg = pal[i * 3 + 1] - g, db = pal[i * 3 + 2] - b
    // Perceptual RGB weighting (redmean approximation).
    const rbar = 0.5 * (pal[i * 3] + r)
    const d = (2 + rbar / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rbar) / 256) * db * db
    if (d < bestD) { bestD = d; best = i }
  }
  return best
}

// ── 2D image helpers (matching sf/detail.mjs) ──

function spread(values, mask, W, H, r, high) {
  const h = new Float32Array(W * H), out = new Float32Array(W * H)
  const pick = high ? Math.max : Math.min, start = high ? -Infinity : Infinity
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = start
    for (let dx = -r; dx <= r; dx++) {
      const px = x + dx
      if (px >= 0 && px < W && mask[y * W + px]) v = pick(v, values[y * W + px])
    }
    h[y * W + x] = v
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = start
    for (let dy = -r; dy <= r; dy++) {
      const py = y + dy
      if (py >= 0 && py < H && h[py * W + x] !== start) v = pick(v, h[py * W + x])
    }
    out[y * W + x] = v === start ? values[y * W + x] : v
  }
  return out
}

function partsOf(mask, W, H) {
  const seen = new Uint8Array(W * H), queue = new Int32Array(W * H), parts = []
  for (let i = 0; i < W * H; i++) {
    if (!mask[i] || seen[i]) continue
    let head = 0, tail = 0, x0 = W, x1 = 0, y0 = H, y1 = 0
    seen[i] = 1; queue[tail++] = i
    const texels = []
    while (head < tail) {
      const t = queue[head++], x = t % W, y = (t - x) / W
      texels.push(t)
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
        const px = x + dx, py = y + dy
        if (px < 0 || py < 0 || px >= W || py >= H) continue
        const j = py * W + px
        if (mask[j] && !seen[j]) { seen[j] = 1; queue[tail++] = j }
      }
    }
    parts.push({ texels, x0, x1, y0, y1 })
  }
  return parts
}

function depthIn(mask, W, H) {
  const d = new Float32Array(W * H).fill(1e6)
  for (let i = 0; i < W * H; i++) if (!mask[i]) d[i] = 0
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x
    if (!d[i]) continue
    if (x) d[i] = Math.min(d[i], d[i - 1] + 1)
    if (y) d[i] = Math.min(d[i], d[i - W] + 1)
    if (x && y) d[i] = Math.min(d[i], d[i - W - 1] + 1.414)
    if (x + 1 < W && y) d[i] = Math.min(d[i], d[i - W + 1] + 1.414)
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x
    if (!d[i]) continue
    if (x + 1 < W) d[i] = Math.min(d[i], d[i + 1] + 1)
    if (y + 1 < H) d[i] = Math.min(d[i], d[i + W] + 1)
    if (x + 1 < W && y + 1 < H) d[i] = Math.min(d[i], d[i + W + 1] + 1.414)
    if (x && y + 1 < H) d[i] = Math.min(d[i], d[i + W - 1] + 1.414)
  }
  return d
}

/**
 * Fills interior non-glass blobs inside glass panes (e.g. a painted-on fake steering wheel, headrest silhouette,
 * or roof-crossbar shadow inside the windscreen/rear glass) while leaving true body pillars (side B-pillars) intact.
 */
function swallowInsideGlass(cls, W, H, viewName, maxArea = 9000) {
  // 1. Mark all non-glass pixels reachable from the image border or from large PAINT/NONE regions.
  //    First swallow tiny isolated PAINT specks (< 350 texels) surrounded by GLASS/TRIM (e.g. roof-seam bleed dots).
  const paintMask = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) if (cls[i] === PAINT) paintMask[i] = 1
  for (const part of partsOf(paintMask, W, H)) {
    if (part.texels.length > 350) continue
    let gNbr = 0, glassNbr = 0, totalNbr = 0
    for (let y = Math.max(0, part.y0 - 2); y <= Math.min(H - 1, part.y1 + 2); y++) {
      for (let x = Math.max(0, part.x0 - 2); x <= Math.min(W - 1, part.x1 + 2); x++) {
        const c = cls[y * W + x]
        if (c !== PAINT) { totalNbr++; if (c === GLASS || c === TRIM) gNbr++; if (c === GLASS) glassNbr++ }
      }
    }
    // (Only at the glass's own height: paint between a grille's dark slats, below the windscreen, is not a pane.)
    const cy = (part.y0 + part.y1) * 0.5
    const atGlass = viewName === 'front' ? cy >= H * 0.55 : viewName === 'rear' ? cy >= H * 0.60 : viewName === 'top' || (cy >= H * 0.45 && cy <= H * 0.87)
    if (totalNbr > 0 && gNbr > totalNbr * 0.85 && (atGlass || glassNbr > totalNbr * 0.3)) {
      for (const t of part.texels) cls[t] = GLASS
    }
  }

  const ext = new Uint8Array(W * H)
  const q = new Int32Array(W * H)
  let head = 0, tail = 0
  const seed = (i) => { if (!ext[i] && cls[i] !== GLASS) { ext[i] = 1; q[tail++] = i } }
  for (let x = 0; x < W; x++) { seed(x); seed((H - 1) * W + x) }
  for (let y = 0; y < H; y++) { seed(y * W); seed(y * W + W - 1) }
  for (let i = 0; i < W * H; i++) if (cls[i] === NONE || cls[i] === PAINT) seed(i)
  while (head < tail) {
    const i = q[head++], x = i % W, y = (i - x) / W
    if (x > 0) seed(i - 1)
    if (x + 1 < W) seed(i + 1)
    if (y > 0) seed(i - W)
    if (y + 1 < H) seed(i + W)
  }
  for (let i = 0; i < W * H; i++) if (cls[i] !== GLASS && !ext[i]) cls[i] = GLASS

  // 2. For front, rear, and top views, any non-PAINT/non-NONE pixel well inside the glass opening (> margin texels
  //    from PAINT/NONE, reachable from GLASS without crossing PAINT/NONE) is interior clutter (painted steering
  //    wheel, headrests, roof crossbar glare) -> swallow cleanly into GLASS.
  if (viewName === 'front' || viewName === 'rear' || viewName === 'top') {
    const insideMask = new Uint8Array(W * H)
    for (let i = 0; i < W * H; i++) if (cls[i] !== PAINT && cls[i] !== NONE && cls[i] !== LAMP && cls[i] !== WHEEL) insideMask[i] = 1
    const distFromBody = depthIn(insideMask, W, H)
    const reach = new Uint8Array(W * H)
    head = 0; tail = 0
    for (let i = 0; i < W * H; i++) if (cls[i] === GLASS) { reach[i] = 1; q[tail++] = i }
    const margin = viewName === 'top' ? 6 : 3
    // Only within the glass's own height: from the windscreen the flood ran on down through wide dark trim into the
    // kidney grilles and the lower bumper, and drew them as panes.
    const yGlass = viewName === 'front' ? H * 0.55 : viewName === 'rear' ? H * 0.60 : 0
    while (head < tail) {
      const i = q[head++], x = i % W, y = (i - x) / W
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const px = x + dx, py = y + dy
        if (px < 0 || py < yGlass || px >= W || py >= H) continue
        const j = py * W + px
        if (!reach[j] && insideMask[j] && distFromBody[j] > margin) {
          reach[j] = 1
          cls[j] = GLASS
          q[tail++] = j
        }
      }
    }
    return
  }

  // 3. On side views, swallow small non-pillar intrusions poking into side windows (never full-height B-pillars).
  const gMask = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) if (cls[i] === GLASS) gMask[i] = 1
  const closed = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) {
    let lastG = -999
    const leftDist = new Int16Array(W).fill(999)
    for (let x = 0; x < W; x++) {
      if (gMask[y * W + x]) lastG = x
      else leftDist[x] = x - lastG
    }
    let nextG = 9999
    for (let x = W - 1; x >= 0; x--) {
      if (gMask[y * W + x]) nextG = x
      else {
        const rd = nextG - x
        if (leftDist[x] <= 36 && rd <= 36 && leftDist[x] + rd <= 48 && cls[y * W + x] !== PAINT && cls[y * W + x] !== NONE) {
          closed[y * W + x] = 1
        }
      }
    }
  }
  for (const part of partsOf(closed, W, H)) {
    const bh = part.y1 - part.y0 + 1
    const bw = part.x1 - part.x0 + 1
    let glassAbove = 0, glassBelow = 0
    for (let x = part.x0; x <= part.x1; x++) {
      if (part.y1 + 2 < H && gMask[(part.y1 + 2) * W + x]) glassAbove++
      if (part.y0 - 2 >= 0 && gMask[(part.y0 - 2) * W + x]) glassBelow++
    }
    if (part.texels.length <= maxArea && (glassAbove > bw * 0.4 || glassBelow > bw * 0.4) && bh < H * 0.45) {
      for (const t of part.texels) cls[t] = GLASS
    }
  }
}

/**
 * Clears specks from a view's classes: a texel with at most one neighbour of its own class takes the class most of its
 * eight neighbours have (five or more), and a patch of fewer than `small` texels set wholly in one other class (paint,
 * trim or lamp) takes that class. Lone texels of trim scattered over paint drew teeth along a headlamp's brow (#262).
 */
function despeckle(cls, W, H, small = 10) {
  const free = (k) => k === PAINT || k === TRIM || k === LAMP || k === GLASS
  // (In place: each change makes more neighbours agree, so it settles; on a copy, pairs of lone texels swapped.)
  const majority = () => { for (let pass = 0, changed = 1; pass < 8 && changed; pass++) {
    changed = 0
    const count = new Uint8Array(256)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const t = y * W + x, own = cls[t]
      if (!free(own)) continue
      count.fill(0)
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if (a || b) count[cls[t + b * W + a]]++
      if (count[own] > 1) continue
      let best = own, most = 0
      for (const k of [PAINT, TRIM, LAMP, GLASS]) if (count[k] > most) { most = count[k]; best = k }
      if (most >= 5 && best !== own) { cls[t] = best; changed++ }
    }
  } }
  majority()
  // A lamp is a whole lens: open it (erode, then grow back within itself), so that one-texel spurs and threads round
  // its edge go to what surrounds them.
  {
    const lamp = new Uint8Array(W * H)
    for (let t = 0; t < W * H; t++) if (cls[t] === LAMP) lamp[t] = 1
    const core = new Uint8Array(W * H)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const t = y * W + x
      if (lamp[t] && lamp[t - 1] && lamp[t + 1] && lamp[t - W] && lamp[t + W] && lamp[t - W - 1] && lamp[t - W + 1] && lamp[t + W - 1] && lamp[t + W + 1]) core[t] = 1
    }
    const snap = Uint8Array.from(cls)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const t = y * W + x
      if (!lamp[t]) continue
      let kept = false
      for (let b = -1; b <= 1 && !kept; b++) for (let a = -1; a <= 1; a++) if (core[t + b * W + a]) { kept = true; break }
      if (kept) continue
      const count = new Map()
      for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) {
        const px = x + a, py = y + b
        if (px < 0 || py < 0 || px >= W || py >= H) continue
        const k = snap[py * W + px]
        if (k !== LAMP && free(k)) count.set(k, (count.get(k) ?? 0) + 1)
      }
      let best = -1, most = 0
      for (const [k, c] of count) if (c > most) { most = c; best = k }
      if (best >= 0) cls[t] = best
    }
  }
  for (const k of [TRIM, LAMP, PAINT]) {
    const mask = new Uint8Array(W * H)
    for (let t = 0; t < W * H; t++) if (cls[t] === k) mask[t] = 1
    for (const part of partsOf(mask, W, H)) {
      // (Paint enclosed by a lamp is part of its lens, up to a larger patch.)
      if (part.texels.length >= (k === PAINT ? 300 : small)) continue
      // What wholly surrounds it.
      let around = -1, whole = true
      for (const t of part.texels) {
        const x = t % W, y = (t - x) / W
        for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const px = x + a, py = y + b
          if (px < 0 || py < 0 || px >= W || py >= H) { whole = false; continue }
          const c = cls[py * W + px]
          if (c === k) continue
          if (around < 0) around = c
          else if (c !== around) whole = false
        }
      }
      if (whole && around >= 0 && free(around) && around !== GLASS && (part.texels.length < small || around === LAMP)) for (const t of part.texels) cls[t] = around
    }
  }
  // (What the lamp's opening and the patches gave over may leave a texel alone again.)
  majority()
  // Smooth single-texel sawtooth steps along PAINT/TRIM borders (lower bumper lips, headlamp/taillamp shoulders)
  // without breaking 2-texel cardinal chrome strips or moldings.
  for (let pass = 0; pass < 2; pass++) {
    const snap = Uint8Array.from(cls)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const t = y * W + x, own = snap[t]
      if (own !== PAINT && own !== TRIM) continue
      const other = own === PAINT ? TRIM : PAINT
      let sameC = 0, otherC = 0
      for (const nIdx of [t - 1, t + 1, t - W, t + W]) {
        if (snap[nIdx] === own) sameC++
        else if (snap[nIdx] === other) otherC++
      }
      if (sameC <= 1 && otherC >= 3) cls[t] = other
    }
  }
}

/**
 * Where the brand's emblems go (#262): one disc on the nose and one on the tail, each of a fixed size (26 to 32
 * texels, 16 to 20 cm), and each drawn into every view that faces it as that view sees it: foreshortened by how far
 * the surface there leans from the view. The hood's badge was found and stamped in the front and top views apart, at
 * two places, and the nose wore two smeared emblems.
 */
function placeBadges(classified, vData, kinds, [w, h, d], brand) {
  const front = classified.front, top = classified.top, rear = classified.rear
  const D = (span) => Math.max(brand === 'marconi' ? 28 : 26, Math.min(brand === 'marconi' ? 32 : 30, Math.round(span * 1.3)))
  // The mean normal of a view's own triangles round a spot, facing the view.
  const normalAt = (name, cx, cy, axis, sign) => {
    const { W, H } = classified[name], norm = vData[name].norm
    let n = [0, 0, 0]
    for (let y = Math.round(cy) - 3; y <= Math.round(cy) + 3; y++) for (let x = Math.round(cx) - 3; x <= Math.round(cx) + 3; x++) {
      if (x < 0 || y < 0 || x >= W || y >= H || classified[name].cls[y * W + x] === NONE) continue
      const o = (y * W + x) * 4
      let v = [norm[o] / 127.5 - 1, norm[o + 1] / 127.5 - 1, norm[o + 2] / 127.5 - 1]
      if (v[axis] * sign < 0) v = v.map((c) => -c)
      n = [n[0] + v[0], n[1] + v[1], n[2] + v[2]]
    }
    const l = Math.hypot(...n) || 1
    return n.map((c) => c / l)
  }
  const lean = (c) => Math.max(0.45, Math.min(1, Math.abs(c)))
  // The nose: found in the front view (or, failing that, the top view's spot brought round to it).
  let nose = front.badgeSpot
  if (!nose && top.badgeSpot) {
    const z = top.badgeSpot.cy / T, x = top.badgeSpot.cx / T
    let y = h - 1
    while (y > 0 && !kinds[(y * d + Math.floor(z)) * w + Math.min(w - 1, Math.floor(x))]) y--
    nose = { cx: z * T, cy: (y + 0.5) * T, span: top.badgeSpot.span }
  }
  top.badgeSpot = null
  front.badgeSpot = null
  if (nose) {
    const size = D(nose.span), n = normalAt('front', nose.cx, nose.cy, 0, 1)
    front.badgeSpot = { cx: nose.cx, cy: nose.cy, sizePx: size, sizePy: Math.round(size * lean(n[0])) }
    if (Math.abs(n[1]) > 0.3) {
      // The same point seen from above: its first cell from the front, along the car.
      const z = Math.min(d - 1, Math.floor(nose.cx / T)), y = Math.min(h - 1, Math.floor(nose.cy / T))
      let x = w - 1
      while (x > 0 && !kinds[(y * d + z) * w + x]) x--
      top.badgeSpot = { cx: (x + 0.5) * T, cy: nose.cx, sizePx: Math.round(size * lean(n[1])), sizePy: size }
    }
  }
  if (rear.badgeSpot) {
    const size = D(rear.badgeSpot.span), n = normalAt('rear', rear.badgeSpot.cx, rear.badgeSpot.cy, 0, -1)
    rear.badgeSpot = { cx: rear.badgeSpot.cx, cy: rear.badgeSpot.cy, sizePx: size, sizePy: Math.round(size * lean(n[0])) }
  } else if (brand) {
    const W = rear.W, H = rear.H, cx = W >> 1
    // Scan down past upper rear glass (skipping any CHMSL LAMP bar) until 4 consecutive trunk/trim rows appear.
    let sawGlass = false, lowestGlass = -1, nonGlassRun = 0, glassBottom = -1
    for (let y = H - 1; y >= Math.floor(H * 0.60); y--) {
      const k = rear.cls[y * W + cx]
      if (k === GLASS) {
        sawGlass = true
        lowestGlass = y
        nonGlassRun = 0
      } else if (sawGlass && k === LAMP && y >= H * 0.72) {
        nonGlassRun = 0
      } else if (sawGlass) {
        nonGlassRun++
        if (nonGlassRun >= 4) {
          glassBottom = lowestGlass
          break
        }
      }
    }
    if (glassBottom >= 0) {
      const cy = Math.max(Math.round(H * 0.57), glassBottom - 22)
      const clearTop = Math.min(H - 1, glassBottom - 4)
      for (let y = Math.max(0, cy - 20); y <= Math.min(clearTop, cy + 20); y++) {
        for (let x = Math.max(0, cx - 22); x <= Math.min(W - 1, cx + 22); x++) {
          const t = y * W + x
          if (rear.cls[t] === TRIM || rear.cls[t] === GLASS) rear.cls[t] = PAINT
        }
      }
      const size = D(22), n = normalAt('rear', W * 0.5, cy, 0, -1)
      rear.badgeSpot = { cx: W * 0.5, cy, sizePx: size, sizePy: Math.round(size * lean(n[0])) }
    }
  }
}

// ── Automatic wheel detection from side views ──

function detectWheelsFromSide(rgba, mr, W, H, hasMR) {
  const xMin = Math.floor(W * 0.05), xMax = Math.floor(W * 0.95)
  // Find lowest occupied row (`ground`) in the car silhouette.
  let ground = H
  for (let y = 0; y < Math.floor(H * 0.25); y++) {
    let cnt = 0
    for (let x = xMin; x < xMax; x++) if (rgba[(y * W + x) * 4 + 3] > 128) cnt++
    if (cnt >= 16) { ground = y; break }
  }
  if (ground >= H) ground = 0

  // Scan ground contact patches (y in [ground .. ground + 3*T]) across x.
  const contact = new Uint8Array(W)
  for (let x = xMin; x < xMax; x++) {
    let hits = 0
    for (let y = ground; y < Math.min(H, ground + 3 * T); y++) {
      if (rgba[(y * W + x) * 4 + 3] > 128) hits++
    }
    if (hits >= 2) contact[x] = 1
  }

  // Group into rear (x < W*0.48) and front (x > W*0.52) contact spans.
  const findAxle = (a, b) => {
    let bestLen = 0, bestMid = (a + b) / 2, runStart = -1
    for (let x = a; x <= b; x++) {
      if (x < b && contact[x]) {
        if (runStart < 0) runStart = x
      } else if (runStart >= 0) {
        const len = x - runStart
        if (len > bestLen) { bestLen = len; bestMid = (runStart + x - 1) * 0.5 }
        runStart = -1
      }
    }
    return { cx: bestMid, span: bestLen }
  }
  const rear = findAxle(Math.floor(W * 0.08), Math.floor(W * 0.46))
  const front = findAxle(Math.floor(W * 0.54), Math.floor(W * 0.92))

  // Measure tyre top at each axle: scan upward from ground along a narrow band around cx until non-tyre/non-rim paint appears.
  const measureWheel = (cx) => {
    const icx = Math.round(cx)
    let topY = ground + 22 * T
    const maxSearch = Math.min(H - 1, ground + Math.floor(H * 0.58))
    let darkRun = 0
    for (let y = ground; y <= maxSearch; y++) {
      let wheelLike = 0, total = 0
      for (let dx = -4; dx <= 4; dx++) {
        const px = icx + dx
        if (px < 0 || px >= W) continue
        const o = (y * W + px) * 4
        if (rgba[o + 3] <= 128) continue
        total++
        const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
        const chroma = mx - mn
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
        const isWheel = hasMR
          ? (mr[o + 1] >= 75 && chroma < 45 && lum < 0.52)
          : (chroma < 32 && lum < 0.42)
        if (isWheel) wheelLike++
      }
      if (total > 0 && wheelLike >= total * 0.5) {
        darkRun++
        topY = y
      } else if (darkRun > 14 * T) {
        break
      }
    }
    const r = Math.max(9 * T, Math.min(18 * T, (topY - ground) * 0.5))
    return { x: cx / T, y: (ground + r) / T, r: r / T, ground: ground / T }
  }
  const rw = measureWheel(rear.cx), fw = measureWheel(front.cx)
  // Average wheel radius & hub height across front & rear for level stance.
  const avgR = (rw.r + fw.r) * 0.5
  const avgY = (rw.y + fw.y) * 0.5
  return [
    { x: rw.x, y: avgY, r: avgR, ground: ground / T },
    { x: fw.x, y: avgY, r: avgR, ground: ground / T },
  ]
}

// ── Pure-GLB 5-view material classification + detail atlas builder ──

/**
 * Makes the five views agree on what each point of the car is (#262). A face between two views (a headlamp's brow,
 * the hood's front edge, the shoulder over a tail lamp) is drawn from both, blended by its normal, and where one view
 * called it paint and the other lamp or trim, the blend left cell-sized teeth of paint in the trim. Each texel finds
 * its point on the car (its view's first cell along the view) and its own triangle's normal (`views.norm`), and takes
 * its class from the view that faces that point most squarely, when that view's first cell there is the same surface.
 */
function reconcileViews(classified, vData, kinds, [w, h, d]) {
  const DIMS = { right: [w, h, d], left: [w, h, d], top: [w, d, h], front: [d, h, w], rear: [d, h, w] }
  const cellAt = {
    right: (u, v, t) => (v * d + d - 1 - t) * w + u,
    left: (u, v, t) => (v * d + t) * w + u,
    top: (u, v, t) => ((h - 1 - t) * d + v) * w + u,
    front: (u, v, t) => (v * d + u) * w + w - 1 - t,
    rear: (u, v, t) => (v * d + u) * w + t,
  }
  // How far in each view first meets the look, per cell (-1: never).
  const first = {}
  for (const name of VIEW_NAMES) {
    const [U, V, D] = DIMS[name], at = cellAt[name], f = new Int16Array(U * V).fill(-1)
    for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) {
      for (let t = 0; t < D; t++) if (kinds[at(u, v, t)]) { f[v * U + u] = t; break }
    }
    first[name] = f
  }
  // A point (in cells) as each view sees it: [u, v, how far in].
  const toView = {
    right: (x, y, z) => [x, y, d - z],
    left: (x, y, z) => [x, y, z],
    top: (x, y, z) => [x, z, h - y],
    front: (x, y, z) => [z, y, w - x],
    rear: (x, y, z) => [z, y, x],
  }
  const fromView = {
    right: (u, v, t) => [u, v, d - t],
    left: (u, v, t) => [u, v, t],
    top: (u, v, t) => [u, h - t, v],
    front: (u, v, t) => [w - t, v, u],
    rear: (u, v, t) => [t, v, u],
  }
  // How squarely each view faces a normal.
  const facing = { right: (n) => n[2], left: (n) => -n[2], top: (n) => n[1], front: (n) => n[0], rear: (n) => -n[0] }
  // (Glass is each view's own: told in its glass band, it is neither given nor taken.)
  const kept = (k) => k === PAINT || k === TRIM || k === LAMP
  const next = {}
  for (const name of VIEW_NAMES) {
    const { W, H, cls } = classified[name], norm = vData[name].norm, U = DIMS[name][0]
    const out = Uint8Array.from(cls)
    for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
      const t = py * W + px
      if (!kept(cls[t])) continue
      const deep = first[name][(py >> 2) * U + (px >> 2)]
      if (deep < 0) continue
      const o = t * 4
      let nrm = [norm[o] / 127.5 - 1, norm[o + 1] / 127.5 - 1, norm[o + 2] / 127.5 - 1]
      if (facing[name](nrm) < 0) nrm = nrm.map((c) => -c) // a face seen from behind
      let best = name, most = facing[name](nrm)
      for (const other of VIEW_NAMES) if (facing[other](nrm) > most + 1e-3) { best = other; most = facing[other](nrm) }
      if (best === name) continue
      const [x, y, z] = fromView[name]((px + 0.5) / T, (py + 0.5) / T, deep)
      const [u, v, far] = toView[best](x, y, z)
      const B = classified[best], BU = DIMS[best][0]
      const bx = Math.floor(u * T), by = Math.floor(v * T)
      if (bx < 0 || by < 0 || bx >= B.W || by >= B.H) continue
      const bDeep = first[best][(by >> 2) * BU + (bx >> 2)]
      if (bDeep < 0 || Math.abs(bDeep - far) > 2.5) continue
      const k = B.cls[by * B.W + bx]
      if (kept(k)) out[t] = k
    }
    next[name] = out
  }
  for (const name of VIEW_NAMES) classified[name].cls.set(next[name])
}

function buildDetailFromGlbViews({ kinds, size, views, hasMR, panoramicRoof = true, badges = true, brand = null }) {
  const [w, h, d] = size
  if (w * T > SLOTS.right[2] || h * T > SLOTS.right[3] || d * T > SLOTS.front[2]) {
    throw new Error(`a look of ${size.join(' x ')} cells does not fit the detail atlas (max ${SLOTS.right[2] / T} x ${SLOTS.right[3] / T} x ${SLOTS.front[2] / T})`)
  }
  const badgeImg = brand && badges ? loadBadge(brand) : null
  // Slice the packed 5-view buffers into per-view objects.
  const vData = {}
  let off = 0
  for (let vi = 0; vi < 5; vi++) {
    const [W, H] = views.dims[vi]
    const len = W * H * 4
    vData[VIEW_NAMES[vi]] = {
      W, H,
      rgba: views.rgba.subarray(off, off + len),
      mr: views.mr.subarray(off, off + len),
      norm: views.norm.subarray(off, off + len),
    }
    off += len
  }

  // 1. Measure dominant body paint RGB + PBR signature from the mid-door zone of the right view.
  const right = vData.right
  const doorR = [], doorG = [], doorB = [], doorRough = [], doorMetal = []
  for (let y = Math.floor(right.H * 0.24); y < Math.floor(right.H * 0.50); y++) {
    for (let x = Math.floor(right.W * 0.32); x < Math.floor(right.W * 0.68); x++) {
      const o = (y * right.W + x) * 4
      if (right.rgba[o + 3] < 200) continue
      const r = right.rgba[o], g = right.rgba[o + 1], b = right.rgba[o + 2]
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
      if (lum < 0.08) continue
      doorR.push(r); doorG.push(g); doorB.push(b)
      if (hasMR) { doorRough.push(right.mr[o + 1]); doorMetal.push(right.mr[o + 2]) }
    }
  }
  const med = (arr, fb) => { if (!arr.length) return fb; arr.sort((a, b) => a - b); return arr[arr.length >> 1] }
  const paintRgb = [med(doorR, 140), med(doorG, 140), med(doorB, 140)]
  const paintRough = med(doorRough, 38)
  const paintMetal = med(doorMetal, 100)
  const paintLum = (0.299 * paintRgb[0] + 0.587 * paintRgb[1] + 0.114 * paintRgb[2]) / 255
  const paintSat = (Math.max(...paintRgb) - Math.min(...paintRgb)) / Math.max(1, Math.max(...paintRgb))
  const paintCol = matchPaletteColour(paintRgb)
  const paintKind = MAT_STEEL | (paintCol << 8)

  // 2. Detect wheels from the right view.
  const wells = detectWheelsFromSide(right.rgba, right.mr, right.W, right.H, hasMR)

  // Color distance helper (Euclidean in RGB + hue awareness).
  const isPaintColor = (r, g, b) => {
    const dr = r - paintRgb[0], dg = g - paintRgb[1], db = b - paintRgb[2]
    const dist = Math.hypot(dr, dg, db)
    if (paintSat > 0.25) {
      // Chromatic paint (e.g. red Marconi 3): require similar hue ratio & strong saturation, allow shade darkening.
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
      const sat = (mx - mn) / Math.max(1, mx)
      if (sat < paintSat * 0.42) return false
      const pNorm = Math.hypot(paintRgb[0], paintRgb[1], paintRgb[2]) || 1
      const cNorm = Math.hypot(r, g, b) || 1
      const cos = (r * paintRgb[0] + g * paintRgb[1] + b * paintRgb[2]) / (pNorm * cNorm)
      return cos > 0.88 && cNorm > pNorm * 0.28
    }
    return dist < 52
  }

  // Low-saturation PBR cars (the charcoal Richter K3 GLB) carry their materials in the metallic-roughness texture far
  // more cleanly than in colour: paint, gloss-black pillars, smoked glass, matte cladding and chrome sit in separate
  // roughness/metal clusters whose colours all overlap (measured on bmw-views2-colour.glb, #262). Colour distance alone
  // threw gloss-black pillars and rocker cladding into PAINT, where a beige repaint smeared them beige.
  const pbrClusters = hasMR && paintSat <= 0.25
  /** One of PAINT / TRIM / GLASS by the PBR cluster a texel sits in, or -1 when it sits in none of them. */
  const pNorm = Math.hypot(paintRgb[0], paintRgb[1], paintRgb[2]) || 1
  const hueOfPaint = (r, g, b) => (r * paintRgb[0] + g * paintRgb[1] + b * paintRgb[2]) / (pNorm * (Math.hypot(r, g, b) || 1))
  const pbrClass = (rough, metal, l, dist, glassBand, r, g, b) => {
    if (metal >= 140 || (metal > paintMetal + 70 && rough < 38)) return TRIM // chrome / brightwork
    if (glassBand && rough <= Math.min(26, paintRough - 20) && metal <= Math.min(8, paintMetal - 1) && l > 0.06 && l < 0.85) return GLASS
    if (rough >= paintRough + 10) return TRIM // matte cladding, rubber, intakes, diffuser, wiper
    if (rough <= paintRough - 8 && l < paintLum * 0.80 && metal <= paintMetal - 2) return TRIM // gloss-black pillars
    const paintLike = Math.abs(rough - paintRough) <= 9 && Math.abs(metal - paintMetal) <= 8
    if (paintLike && dist < 44 && l >= paintLum * 0.45) return PAINT
    // Paint in its own shadow (a door handle's recess, a shut line, the underside of a crease): the same PBR and hue,
    // only darker. Its darkness is drawn by the seams; told as trim it drew short black bars on a repaint.
    if (paintLike && l >= paintLum * 0.30 && l < paintLum && hueOfPaint(r, g, b) > 0.985) return PAINT
    return -1
  }

  // 3. Classify every view into PAINT / GLASS / LAMP / TRIM / WHEEL / NONE and write the detail atlas.
  // Rear-tail proximity mask (cells within front-most 28% from rear bumper) prevents door-mounted wing mirrors from ever entering rear lamp zones.
  const rearTailCell = new Uint8Array(d * h)
  const rearDepthLimit = Math.max(1, Math.floor(w * 0.28))
  for (let ry = 0; ry < h; ry++) for (let rz = 0; rz < d; rz++) {
    for (let rx = 0; rx < rearDepthLimit; rx++) {
      if (kinds[(ry * d + rz) * w + rx]) { rearTailCell[ry * d + rz] = 1; break }
    }
  }
  const isRearTail = (x, y) => rearTailCell[Math.min(h - 1, y >> 2) * d + Math.min(d - 1, x >> 2)] === 1

  const atlas = new Uint8Array(DETAIL_SIZE[0] * DETAIL_SIZE[1] * 4)
  const classes = {}

  const classified = {}
  for (const name of VIEW_NAMES) {
    const { W, H, rgba, mr } = vData[name]
    const n = W * H
    const cls = new Uint8Array(n).fill(NONE)
    const wheel = new Uint8Array(n)
    const lum = new Float32Array(n)
    const alpha = new Float32Array(n)

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const t = y * W + x, o = t * 4
        if (rgba[o + 3] < 128) continue
        alpha[t] = rgba[o + 3] / 255
        const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
        const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255
        lum[t] = l
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
        const sat = (mx - mn) / Math.max(1, mx)
        const rough = hasMR ? mr[o + 1] : 128
        const metal = hasMR ? mr[o + 2] : 0

        // Side wheel zones first.
        if (name === 'right' || name === 'left') {
          let inWheel = false
          for (const wl of wells) {
            const dx = x / T - wl.x, dy = y / T - wl.y
            const dist = Math.hypot(dx, dy)
            // Circular arch + tyre zone (wide enough to cover the dark arch recess without biting painted fender).
            if (dist <= wl.r * 1.18 && !isPaintColor(r, g, b)) {
              wheel[t] = 1
              cls[t] = WHEEL
              inWheel = true
              break
            }
          }
          if (inWheel) continue
        }

        // Front/rear end views: bottom outer tyres.
        if ((name === 'front' || name === 'rear') && y < H * 0.42) {
          const distEdge = Math.min(x, W - 1 - x) / W
          if (distEdge < 0.22 && !isPaintColor(r, g, b) && l < 0.30 && (!hasMR || rough >= 100)) {
            cls[t] = RUBBER
            continue
          }
        }

        // Greenhouse glass detection.
        // (A PBR car's roof rails run just above its side glass: its band stops below them.)
        const inSideGlassBand = (name === 'right' || name === 'left') && y >= H * 0.48 && y <= H * (pbrClusters ? 0.87 : 0.96) && x >= W * 0.12 && x <= W * 0.80
        const inFrontGlassBand = name === 'front' && y >= H * 0.56 && x >= W * 0.14 && x <= W * 0.86
        const inRearGlassBand = name === 'rear' && y >= H * 0.62 && x >= W * 0.14 && x <= W * 0.86
        const inTopGlassBand = name === 'top' && x >= W * 0.03 && x <= W * 0.78 && y >= H * 0.12 && y <= H * 0.88

        // Automotive glass separates from body paint via two complementary PBR signatures:
        //   1. Over metallic paint (paintMetal >= 30, e.g. bright-red metallic): glass is dielectric (much lower metal).
        //   2. Over low-metal / dark paint (e.g. charcoal SUV): glass is far glossier than paint (much lower roughness)
        //      and non-metallic, even when smoked/tinted down to lum ~0.12.
        const dist = Math.hypot(r - paintRgb[0], g - paintRgb[1], b - paintRgb[2])
        const inGlassBand = inSideGlassBand || inFrontGlassBand || inRearGlassBand || inTopGlassBand
        const pbr = pbrClusters ? pbrClass(rough, metal, l, dist, inGlassBand && sat < 0.32, r, g, b) : -1
        const isGlossyGlass = pbrClusters
          ? pbr === GLASS
          : hasMR
          ? (
              (paintMetal >= 30 && rough < 96 && metal < paintMetal - 20 && sat < 0.26 && l > 0.20) ||
              (rough <= Math.min(34, paintRough - 14) && metal <= Math.min(18, Math.max(8, paintMetal)) && sat < 0.32 && l > 0.08 && l < 0.85)
            )
          : (sat < 0.18 && l > 0.18 && !isPaintColor(r, g, b))

        if (inGlassBand && isGlossyGlass) {
          cls[t] = GLASS
          continue
        }

        // Panoramic tinted glass roof on top view (dark low-roughness roof center between windscreen & rear glass).
        // Taper the lateral margin smoothly with the fastback roof rails and require clearly darker colour than
        // painted roof rails so it NEVER bites a black notch into the red rear roof rail!
        if (panoramicRoof && name === 'top' && x >= W * 0.14 && x <= W * 0.72) {
          const tRear = Math.max(0, Math.min(1, (W * 0.42 - x) / (W * 0.28)))
          const latMargin = 0.20 + 0.08 * tRear
          const darkerThanPaint = l < paintLum * 0.68 && (paintSat < 0.22 || r < paintRgb[0] * 0.76)
          if (y >= H * latMargin && y <= H * (1 - latMargin) && darkerThanPaint && (!hasMR || rough < 85)) {
            cls[t] = GLASS
            continue
          }
        }

        // Lamp zones (check rear tail lamps BEFORE paint so red tail-lamp lenses don't get classified as red paint!).
        // On swept-back chromatic cars (e.g. red Marconi 3), `top` view sees into the front headlamp lens (which must
        // stay desaturated smoked LAMP rather than raw blue-sky TRIM). On low-sat dark SUVs (Richter K3), `top` view
        // only grazes the overhead-glare upper brow above the vertical headlamp, so `front` + `side` own the lens.
        const inFrontLamp =
          (name === 'front' && y >= H * 0.38 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.21 && Math.abs(x - W * 0.5) <= W * 0.47) ||
          ((name === 'right' || name === 'left') && x >= W * 0.82 && y >= H * 0.38 && y <= H * 0.64) ||
          ((paintSat > 0.25 || pbrClusters) && name === 'top' && x >= W * 0.80 && Math.abs(y - H * 0.5) >= H * 0.22 && Math.abs(y - H * 0.5) <= H * 0.46)
        const inRearLamp =
          (name === 'rear' && y >= H * 0.44 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.20 && Math.abs(x - W * 0.5) <= W * 0.47 && isRearTail(x, y)) ||
          ((name === 'right' || name === 'left') && x <= W * 0.14 && y >= H * 0.44 && y <= H * 0.64) ||
          (name === 'top' && x <= W * 0.13 && Math.abs(y - H * 0.5) >= H * 0.22 && Math.abs(y - H * 0.5) <= H * 0.46)

        if (inRearLamp && (!isPaintColor(r, g, b) || (hasMR && metal < paintMetal - 22)) && l > 0.14 && (!hasMR || rough < 140)) {
          cls[t] = LAMP
          continue
        }

        // Front headlamp PBR optics check (BEFORE paint so glossy/metallic lenses & smoked reflector pockets inside
        // dark-charcoal SUV headlamps never get misclassified as body paint and turn white on light repaints!).
        if (inFrontLamp && hasMR && (metal > paintMetal + 15 || rough < paintRough - 10) && sat < 0.28 && l > 0.06) {
          cls[t] = LAMP
          continue
        }

        // Paint check (before front lamp/trim so painted fenders stay paint).
        // On low-sat SUVs (Richter K3), overhead reflections and dark creases along the front headlamp brow on `top`
        // view belong to the curved hood crease and are drawn cleanly by `front` + `side` views.
        // (Not on a PBR car: its views are reconciled (reconcileViews), and forced to paint here the brow drew teeth of
        // paint into the headlamp where the front view saw lens.)
        const isTopLampBrowGlare =
          paintSat <= 0.25 && !pbrClusters && name === 'top' && x >= W * 0.78 && Math.abs(y - H * 0.5) >= H * 0.20 && sat < 0.28
        if (isTopLampBrowGlare) {
          cls[t] = PAINT
          continue
        }
        if (pbrClusters) {
          // By its PBR cluster; between clusters, paint only where it is near paint in both roughness and colour.
          if (pbr === PAINT || pbr === TRIM) { cls[t] = pbr; continue }
          if (pbr === -1 && Math.abs(rough - paintRough) <= 14 && dist < 52 && l >= paintLum * 0.45) { cls[t] = PAINT; continue }
        } else if (isPaintColor(r, g, b) && (!hasMR || rough < 115)) {
          cls[t] = PAINT
          continue
        }

        // Front headlamp housing: classify the whole smoked/clear non-paint lens uniformly as LAMP (instead of
        // fracturing dark interior reflector pockets into jagged TRIM islands around the perimeter).
        if (inFrontLamp && sat < 0.28 && l > 0.06 && (!hasMR || rough < 145)) {
          cls[t] = LAMP
          continue
        }

        // Matte dark trim, pillars, grilles, diffusers, mirror stalks, badges.
        cls[t] = TRIM
      }
    }

    // Swallow fake painted steering wheels / interior silhouettes enclosed inside glass panes.
    swallowInsideGlass(cls, W, H, name)

    // Swallow enclosed PAINT islands trapped inside front headlamp housings (e.g. dark smoked reflector pockets on
    // charcoal SUVs whose RGB matches charcoal paint) so white/light repaints NEVER splatter paint inside headlights!
    if (name === 'front' || name === 'right' || name === 'left') {
      const inZone = (x, y) =>
        (name === 'front' && y >= H * 0.38 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.20 && Math.abs(x - W * 0.5) <= W * 0.47) ||
        ((name === 'right' || name === 'left') && x >= W * 0.82 && y >= H * 0.38 && y <= H * 0.64)
      const vis = new Uint8Array(n)
      const q = new Int32Array(n)
      let head = 0, tail = 0
      // Seed from PAINT pixels on or outside the front-lamp zone boundary.
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const t = y * W + x
        if (cls[t] !== PAINT) continue
        if (!inZone(x, y)) { vis[t] = 1; q[tail++] = t }
      }
      while (head < tail) {
        const cur = q[head++], cx = cur % W, cy = (cur - cx) / W
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx, ny = cy + dy
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
          const ni = ny * W + nx
          if (!vis[ni] && cls[ni] === PAINT) { vis[ni] = 1; q[tail++] = ni }
        }
      }
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const t = y * W + x
        if (cls[t] === PAINT && !vis[t] && inZone(x, y)) cls[t] = LAMP
      }
    }

    // Absorb 3-texel anti-aliased pale window-border fringe into GLASS so the clean black frit band covers it
    // instead of leaving white jagged fringe along the A-pillar and window surrounds.
    for (let pass = 0; pass < 3; pass++) {
      const snap = Uint8Array.from(cls)
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const t = y * W + x
        if (snap[t] !== TRIM) continue
        if (snap[t - 1] !== GLASS && snap[t + 1] !== GLASS && snap[t - W] !== GLASS && snap[t + W] !== GLASS) continue
        const o = t * 4, r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
        const sat = (mx - mn) / Math.max(1, mx)
        // (Not chrome: a PBR car's bright window strip is brightwork, not fringe.)
        if (sat < 0.25 && lum[t] > 0.26 && !(pbrClusters && mr[o + 2] >= 140)) cls[t] = GLASS
      }
    }
    // Scrub tiny bright isolated flecks along the upper edge of the rear glass (`suv-close-rear.png`).
    if (name === 'rear') {
      const topSpeckMask = new Uint8Array(n)
      for (let y = Math.floor(H * 0.60); y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const t = y * W + x
        if (cls[t] === TRIM && lum[t] > 0.34) topSpeckMask[t] = 1
      }
      for (const part of partsOf(topSpeckMask, W, H)) {
        if (part.texels.length > 12) continue
        let touchesGlass = false
        for (const t of part.texels) {
          if (cls[t - 1] === GLASS || cls[t + 1] === GLASS || cls[t - W] === GLASS || cls[t + W] === GLASS) { touchesGlass = true; break }
        }
        if (touchesGlass) for (const t of part.texels) cls[t] = GLASS
      }
    }

    // On rear view, promote dark/red tail-lamp lens pixels enclosed right beside detected tail-lamp reverse bars
    // into LAMP so the entire brake-light lens glows rich crimson red at night (not just the white reverse bar).
    if (name === 'rear' || name === 'right' || name === 'left') {
      for (let pass = 0; pass < 4; pass++) {
        const snap = Uint8Array.from(cls)
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
          const t = y * W + x
          if (snap[t] !== TRIM && snap[t] !== PAINT) continue
          const inRearZone =
            (name === 'rear' && y >= H * 0.44 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.21 && Math.abs(x - W * 0.5) <= W * 0.46 && isRearTail(x, y)) ||
            ((name === 'right' || name === 'left') && x <= W * 0.14 && y >= H * 0.44 && y <= H * 0.64)
          if (!inRearZone) continue
          if (snap[t - 1] !== LAMP && snap[t + 1] !== LAMP && snap[t - W] !== LAMP && snap[t + W] !== LAMP) continue
          const o = t * 4, r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
          const isReddish = r > g * 1.45 && r > b * 1.25 && r > 55
          const isLens = snap[t] === TRIM && lum[t] > 0.22
          if (isReddish || isLens) cls[t] = LAMP
        }
      }
      // Center high-mounted stop lamp (CHMSL) bar at the top center of the rear glass.
      if (name === 'rear') {
        let topGlassY = -1
        const cxMid = W >> 1
        for (let y = H - 1; y >= Math.floor(H * 0.65); y--) {
          if (cls[y * W + cxMid] === GLASS) { topGlassY = y; break }
        }
        if (topGlassY > 10) {
          const halfBar = Math.max(8, Math.round(W * 0.08))
          for (let y = Math.max(0, topGlassY - 5); y <= topGlassY - 2; y++) {
            for (let x = Math.max(0, cxMid - halfBar); x <= Math.min(W - 1, cxMid + halfBar); x++) {
              if (cls[y * W + x] === GLASS) cls[y * W + x] = LAMP
            }
          }
        }
      }
    }

    // Locate and erase source OEM badges on front/rear/top paint whenever `--no-badges` is passed OR a fictional
    // `brand` ('marconi' | 'richter') is stamped in their place (#569).
    let badgeSpot = null
    if ((!badges || brand) && (name === 'front' || name === 'rear' || name === 'top')) {
      const nonPaint = new Uint8Array(n)
      for (let t = 0; t < n; t++) if (cls[t] === TRIM) nonPaint[t] = 1
      let bx0 = W, by0 = H, bx1 = -1, by1 = -1
      for (const part of partsOf(nonPaint, W, H)) {
        const bw = part.x1 - part.x0 + 1, bh = part.y1 - part.y0 + 1
        if (part.texels.length >= 450 || bw >= 36 || bh >= 36) continue
        // Check if surrounded predominantly by PAINT.
        let paintNbr = 0, totalNbr = 0
        for (let y = Math.max(0, part.y0 - 2); y <= Math.min(H - 1, part.y1 + 2); y++) {
          for (let x = Math.max(0, part.x0 - 2); x <= Math.min(W - 1, part.x1 + 2); x++) {
            const c = cls[y * W + x]
            if (c !== TRIM) { totalNbr++; if (c === PAINT) paintNbr++ }
          }
        }
        if (totalNbr <= 0 || paintNbr <= totalNbr * 0.72) continue
        const pcx = (part.x0 + part.x1) * 0.5, pcy = (part.y0 + part.y1) * 0.5
        const inCenterBadge =
          (name === 'front' && Math.abs(pcx - W * 0.5) < W * 0.08 && pcy >= H * 0.40 && pcy <= H * 0.68 && bw >= 4 && bh >= 4) ||
          (name === 'rear' && Math.abs(pcx - W * 0.5) < W * 0.08 && pcy >= H * 0.45 && pcy <= H * 0.72 && bw >= 4 && bh >= 4) ||
          (name === 'top' && Math.abs(pcy - H * 0.5) < H * 0.08 && pcx >= W * 0.75 && bw >= 4 && bh >= 4)
        if (!badges && paintNbr > totalNbr * 0.85) {
          for (const t of part.texels) cls[t] = PAINT
        }
        if (inCenterBadge) {
          for (const t of part.texels) cls[t] = PAINT
          // Also clear 1-texel halo right around the source emblem so zero dark/silver rim leaks under the new badge.
          for (let y = Math.max(0, part.y0 - 1); y <= Math.min(H - 1, part.y1 + 1); y++) {
            for (let x = Math.max(0, part.x0 - 1); x <= Math.min(W - 1, part.x1 + 1); x++) {
              if (cls[y * W + x] === TRIM) cls[y * W + x] = PAINT
            }
          }
          if (part.x0 < bx0) bx0 = part.x0
          if (part.y0 < by0) by0 = part.y0
          if (part.x1 > bx1) bx1 = part.x1
          if (part.y1 > by1) by1 = part.y1
        }
      }
      if (bx1 >= bx0) {
        // Clear a generous 4-5 texel shadow/outline halo around the erased source OEM emblem on front/rear paint so zero
        // stray smudge survives behind or above small replacement emblems (e.g. Marconi M rear trunk smudge).
        if (name === 'front' || name === 'rear') {
          const hx0 = Math.max(Math.floor(W * 0.40), bx0 - 4)
          const hx1 = Math.min(Math.ceil(W * 0.60), bx1 + 4)
          const hy0 = Math.max(Math.floor(H * 0.38), by0 - 4)
          const hy1 = Math.min(Math.ceil(H * 0.74), by1 + 5)
          for (let y = hy0; y <= hy1; y++) for (let x = hx0; x <= hx1; x++) {
            const t = y * W + x
            if (cls[t] !== TRIM) continue
            let adjGlassOrLamp = false
            for (const q of [-1, 1, -W, W]) {
              const nk = cls[t + q]
              if (nk === GLASS || nk === LAMP || nk === NONE) { adjGlassOrLamp = true; break }
            }
            if (!adjGlassOrLamp) cls[t] = PAINT
          }
        }
        if (badgeImg) {
          const bw = bx1 - bx0 + 1, bh = by1 - by0 + 1
          const span = Math.max(bw, bh)
          const cx = name === 'top' ? (bx0 + bx1) * 0.5 + 0.5 : W * 0.5
          const cy = name === 'top' ? H * 0.5 : (by0 + by1) * 0.5 + 0.5
          badgeSpot = { cx, cy, span }
        }
      }
    }
    despeckle(cls, W, H)
    classified[name] = { W, H, rgba, mr, n, cls, wheel, lum, alpha, badgeSpot }
  }

  reconcileViews(classified, vData, kinds, size)
  if (badgeImg) placeBadges(classified, vData, kinds, size, brand)
  // Keep central front grille trim/chrome strictly free of misprojected side-view or top-view LAMP texels before despeckle.
  {
    const f = classified.front
    for (let y = 0; y < f.H; y++) for (let x = 0; x < f.W; x++) {
      if (Math.abs(x - f.W * 0.5) < f.W * 0.22 && f.cls[y * f.W + x] === LAMP) f.cls[y * f.W + x] = TRIM
    }
    const topV = classified.top
    for (let y = 0; y < topV.H; y++) for (let x = Math.floor(topV.W * 0.78); x < topV.W; x++) {
      if (Math.abs(y - topV.H * 0.5) < topV.H * 0.22 && topV.cls[y * topV.W + x] === LAMP) topV.cls[y * topV.W + x] = TRIM
    }
  }
  for (const name of VIEW_NAMES) despeckle(classified[name].cls, classified[name].W, classified[name].H)

  for (const name of VIEW_NAMES) {
    const { W, H, rgba, mr, n, cls, wheel, lum, alpha, badgeSpot } = classified[name]

    // Thin shut-line seams on PAINT (door cuts, hood cut, trunk cut): exact same thin-seam filter as sf/detail.mjs.
    const isPaint = new Uint8Array(n)
    for (let t = 0; t < n; t++) if (cls[t] === PAINT && !wheel[t]) isPaint[t] = 1
    const shut = spread(spread(lum, isPaint, W, H, 3, true), isPaint, W, H, 3, false)
    const all = new Uint8Array(n).fill(1), within = spread(alpha, all, W, H, 4, false)
    const seam = new Float32Array(n), seamMask = new Uint8Array(n)
    for (let t = 0; t < n; t++) {
      if (isPaint[t] && within[t] > 0.5) {
        seam[t] = Math.max(0, Math.min(0.50, ((shut[t] - lum[t]) / Math.max(shut[t], 0.08) - 0.12) * 2.8))
        if (seam[t] > 0.08) seamMask[t] = 1
      }
    }
    for (const part of partsOf(seamMask, W, H)) {
      const long = Math.max(part.x1 - part.x0, part.y1 - part.y0) + 1
      let fat = 0
      for (const t of part.texels) {
        const x = t % W, y = (t - x) / W
        if (x >= 2 && x + 2 < W && y >= 2 && y + 2 < H && seamMask[t - 2] && seamMask[t + 2] && seamMask[t - 2 * W] && seamMask[t + 2 * W]) fat++
      }
      if (long < SEAM_LONG || part.texels.length > long * SEAM_WIDE || fat > part.texels.length * 0.12) {
        for (const t of part.texels) seamMask[t] = 0
      }
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x
      if (!seam[t] || seamMask[t]) continue
      let beside = false
      for (let b = -1; b <= 1 && !beside; b++) for (let a = -1; a <= 1 && !beside; a++) {
        const px = x + a, py = y + b
        beside = px >= 0 && py >= 0 && px < W && py < H && seamMask[py * W + px] === 1
      }
      if (!beside) seam[t] = 0
    }
    // Flush door handles: short, compact shadow creases in the paint along the beltline, too short and too fat for a
    // shut line (SEAM_LONG), kept as a soft recess so a repainted handle still reads (#262).
    if (name === 'right' || name === 'left') {
      const bright = spread(lum, isPaint, W, H, 6, true)
      const crease = new Uint8Array(n), dark = new Float32Array(n)
      for (let y = Math.floor(H * 0.48); y < Math.floor(H * 0.68); y++) for (let x = Math.floor(W * 0.22); x < Math.floor(W * 0.72); x++) {
        const t = y * W + x
        if (!isPaint[t] || bright[t] <= 0) continue
        dark[t] = 1 - lum[t] / bright[t]
        if (dark[t] > 0.22) crease[t] = 1
      }
      for (const part of partsOf(crease, W, H)) {
        const long = part.x1 - part.x0 + 1, tall = part.y1 - part.y0 + 1
        let mean = 0
        for (const t of part.texels) mean += dark[t]
        mean /= part.texels.length
        // (A handle is some 20 to 64 texels long, 12 to 40 cm, and clearly darker than the door round it.)
        if (long < 20 || long > 64 || tall > 20 || tall * 2 > long || mean < 0.3) continue
        for (const t of part.texels) seam[t] = Math.max(seam[t], Math.min(0.6, (dark[t] - 0.12) * 1.6))
      }
    }

    // Black ceramic frit band around every glass pane.
    const glassMask = new Uint8Array(n)
    for (let t = 0; t < n; t++) if (cls[t] === GLASS && !wheel[t]) glassMask[t] = 1
    const deep = depthIn(glassMask, W, H)

    // Fringe de-bleeding on non-paint features touching paint so white/silver repaints have zero colour halo.
    const fringe = new Uint8Array(n)
    const isThing = (t) => cls[t] !== NONE && cls[t] !== PAINT && cls[t] !== GLASS && cls[t] !== WHEEL && cls[t] !== RUBBER
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x
      if (!isThing(t)) continue
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const px = x + a, py = y + b
        if (px >= 0 && py >= 0 && px < W && py < H && isPaint[py * W + px]) fringe[t] = 1
      }
    }

    // Pale texture-gutter halo on trim along the silhouette: a trim texel beside empty space, much brighter than the
    // trim just inside it, is given that trim's colour.
    const halo = new Array(n)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x
      if (cls[t] !== TRIM) continue
      const outer = x === 0 || y === 0 || x === W - 1 || y === H - 1 || cls[t - 1] === NONE || cls[t + 1] === NONE || cls[t - W] === NONE || cls[t + W] === NONE
      if (!outer) continue
      let sr = 0, sg = 0, sb = 0, sl = 0, cnt = 0
      for (let q = -3; q <= 3; q++) for (let p = -3; p <= 3; p++) {
        const px = x + p, py = y + q
        if (px < 1 || py < 1 || px >= W - 1 || py >= H - 1) continue
        const j = py * W + px
        if (cls[j] !== TRIM || cls[j - 1] === NONE || cls[j + 1] === NONE || cls[j - W] === NONE || cls[j + W] === NONE) continue
        sr += rgba[j * 4]; sg += rgba[j * 4 + 1]; sb += rgba[j * 4 + 2]; sl += lum[j]; cnt++
      }
      if (cnt >= 4 && lum[t] > (sl / cnt) * 1.5 + 0.05) halo[t] = [sr / cnt, sg / cnt, sb / cnt]
    }

    // Write atlas slot (rows in `views` are ALREADY +y / +z increasing, matching `pieces.ts` `detailAt`!).
    const [sx, sy] = SLOTS[name]
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const t = y * W + x, so = t * 4
        let r = 0, g = 0, b = 0, a = 0
        if (cls[t] === NONE) a = 0
        else if (cls[t] === WHEEL) { a = 1; [r, g, b] = ARCH }
        else if (cls[t] === PAINT) { a = seam[t]; [r, g, b] = SEAM }
        else if (cls[t] === GLASS) {
          const band = Math.max(0, Math.min(1, (BAND + BAND_EDGE - deep[t]) / (2 * BAND_EDGE)))
          a = 1
          r = CLEAR[0] + (PANE[0] - CLEAR[0]) * band
          g = CLEAR[1] + (PANE[1] - CLEAR[1]) * band
          b = CLEAR[2] + (PANE[2] - CLEAR[2]) * band
        } else if ((name === 'front' || name === 'rear') && cls[t] === RUBBER) {
          a = 0
        } else {
          a = alpha[t]; r = rgba[so]; g = rgba[so + 1]; b = rgba[so + 2]
          const baseLum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
          // Keep thin dark flush trim (door handles, side fender cameras, window moldings) crisp instead of fading
          // their outer 1-texel border into transparency when surrounded by brighter body paint.
          const keepCrispDarkTrim = cls[t] === TRIM && baseLum < 0.22 && baseLum < paintLum * 0.55
          if (fringe[t] && !keepCrispDarkTrim) {
            let wr = 0, wg = 0, wb = 0, cnt = 0
            for (let q = -1; q <= 1; q++) for (let p = -1; p <= 1; p++) {
              const px = x + p, py = y + q
              if (px < 0 || py < 0 || px >= W || py >= H) continue
              const j = py * W + px
              if (isThing(j) && !fringe[j]) { wr += rgba[j * 4]; wg += rgba[j * 4 + 1]; wb += rgba[j * 4 + 2]; cnt++ }
            }
            if (cnt) {
              wr /= cnt; wg /= cnt; wb /= cnt
              const dr = paintRgb[0] - wr, dg = paintRgb[1] - wg, db = paintRgb[2] - wb
              const span = dr * dr + dg * dg + db * db
              const paintShare = span > 400 ? Math.max(0, Math.min(1, ((r - wr) * dr + (g - wg) * dg + (b - wb) * db) / span)) : 0
              a *= 1 - paintShare; r = wr; g = wg; b = wb
            }
          }
          // Eliminate white-background PNG anti-aliasing halo on dark trim (A-pillars, mirror undersides, window
          // surrounds, lamp rims) and keep isolated emblems clean neutral satin silver with zero paint tint.
          if (cls[t] === TRIM) {
            // A pale texture-gutter halo on the silhouette takes the colour of the trim just inside it (never a painted
            // black: a 7-texel black halo round every trim edge drew jagged black outlines round mirrors, grilles and
            // bumpers, #262). Chrome keeps its own colour.
            const chrome = hasMR && mr[so + 2] >= 140
            if (!chrome && halo[t]) [r, g, b] = halo[t]
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
            const sat = (mx - mn) / Math.max(1, mx)
            const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255
            if ((name === 'front' || name === 'rear' || name === 'top') && chrome && l > 0.58) {
              // Compress studio-white chrome into satin chrome so grilles stay crisp by day without glaring white dots at night.
              const s = 0.58 + (l - 0.58) * 0.36
              const satChr = Math.min(186, Math.round(s * 255))
              r = satChr; g = satChr; b = Math.min(186, satChr + 2)
            } else if (name === 'top' && sat < 0.25 && l > 0.62) {
              // Tone down overhead softbox white-out glare on top chrome grille lips and roof-rail corners.
              const satChr = Math.round(Math.min(165, 130 + (l - 0.62) * 90))
              r = satChr; g = satChr; b = Math.min(172, satChr + 4)
            } else if (sat > 0.14) {
              // Desaturate both source-paint chromatic bounce (e.g. dark red on headlamp bezels & wiper cowls at any
              // luminance) and high-saturation sky/paint reflections on non-edge trim & headlamp housings.
              let isPaintBounce = false
              if (paintSat > 0.25) {
                const pNorm = Math.hypot(paintRgb[0], paintRgb[1], paintRgb[2]) || 1
                const cNorm = Math.hypot(r, g, b) || 1
                isPaintBounce = (r * paintRgb[0] + g * paintRgb[1] + b * paintRgb[2]) / (pNorm * cNorm) > 0.72
              }
              if (isPaintBounce) {
                const neut = Math.round(Math.min(215, Math.max(18, l * 225)))
                r = neut; g = neut; b = Math.min(222, neut + 3)
              } else if (sat > 0.18 && l > 0.28) {
                const neut = Math.round(Math.min(215, Math.max(45, l * 235)))
                r = neut; g = neut; b = Math.min(225, neut + 4)
              }
            }
          } else if (cls[t] === LAMP) {
            const isRear = name === 'rear' || ((name === 'right' || name === 'left' || name === 'top') && x < W * 0.5)
            if (isRear) {
              // Authentic bright automotive crimson brake/tail lamp colour so braking glows unmistakable red at night,
              // with soft 1-texel perimeter feathering so the upper curved shoulder blends cleanly without red sawteeth.
              const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255
              const boost = Math.max(0.70, Math.min(1.0, 0.58 + l * 0.72)) * (fringe[t] ? 0.72 : 1.0)
              r = Math.round(245 * boost); g = Math.round(26 * boost); b = Math.round(16 * boost)
              if (fringe[t]) a *= 0.56
            } else {
              // Front headlamp: desaturate chromatic bounce (blue sky & red bumper reflection on white repaints!)
              // with a smooth reflector contrast ramp and soft outer-edge anti-aliasing into surrounding body paint.
              const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
              const sat = (mx - mn) / Math.max(1, mx)
              if (sat > 0.08) {
                const neut = Math.round(0.32 * r + 0.50 * g + 0.18 * b)
                r = neut; g = neut; b = Math.min(255, neut + 5)
              }
              const l2 = (0.299 * r + 0.587 * g + 0.114 * b) / 255
              const nearPaintAbove = (y + 1 < H && isPaint[(y + 1) * W + x]) || (y + 2 < H && isPaint[(y + 2) * W + x])
              if (name === 'top') {
                // Overhead view of headlamp upper rim catches bright studio softbox glare; clamp to sleek smoked lens
                // so triplanar blending never paints a white eyebrow across the top of the front headlight.
                const topLum = pbrClusters ? Math.min(fringe[t] ? 42 : 68, Math.round(14 + l2 * 52)) : Math.min(108, Math.round(32 + l2 * 76))
                r = topLum; g = topLum + 2; b = Math.min(116, topLum + 6)
                if (!pbrClusters) a *= fringe[t] ? 0.45 : 0.72
                else if (fringe[t]) a *= 0.58
              } else if (nearPaintAbove || fringe[t]) {
                // Soften outer/upper headlamp brow texels toward smoked polycarbonate so glare never forms a white eyebrow.
                a *= 0.58
                if (l2 > 0.22) { r = 46; g = 50; b = 56 }
              } else if (l2 > 0.22) {
                const ramp = Math.max(0, Math.min(1, (l2 - 0.22) / 0.36))
                const lift = Math.min(200, Math.round(r * 0.88 + ramp * (r * 0.08 + 14)))
                r = lift; g = Math.min(202, lift + 2); b = Math.min(204, lift + 4)
              }
            }
          }
        }
        if (a <= 0) continue
        const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
        atlas[o] = Math.round(r); atlas[o + 1] = Math.round(g); atlas[o + 2] = Math.round(b); atlas[o + 3] = Math.round(a * 255)
      }
    }
    // Replace distorted GLB rear license plate characters on the tailgate recess with a crisp California-style plate.
    if (name === 'rear') {
      const plateMask = new Uint8Array(n)
      const pxMin = Math.floor(W * 0.36), pxMax = Math.ceil(W * 0.64)
      const pyMin = Math.floor(H * 0.43), pyMax = Math.ceil(H * 0.56)
      for (let y = pyMin; y <= pyMax; y++) for (let x = pxMin; x <= pxMax; x++) {
        const t = y * W + x
        if (cls[t] === TRIM && lum[t] > 0.26) plateMask[t] = 1
      }
      let bestPlate = null
      for (const part of partsOf(plateMask, W, H)) {
        const pw = part.x1 - part.x0 + 1, ph = part.y1 - part.y0 + 1
        if (pw >= 24 && ph >= 8 && Math.abs((part.x0 + part.x1) * 0.5 - W * 0.5) < W * 0.06) {
          if (!bestPlate || part.texels.length > bestPlate.texels.length) bestPlate = part
        }
      }
      if (bestPlate) {
        const px0 = Math.max(0, bestPlate.x0 - 2), px1 = Math.min(W - 1, bestPlate.x1 + 2)
        const py0 = Math.max(0, bestPlate.y0 - 1), py1 = Math.min(H - 1, bestPlate.y1 + 1)
        for (let y = py0; y <= py1; y++) {
          for (let x = px0; x <= px1; x++) {
            const border = x === px0 || x === px1 || y === py0 || y === py1
            const topBand = !border && y >= py1 - 2
            const [pr, pg, pb] = border ? [36, 38, 42] : topBand ? [48, 72, 110] : [214, 218, 222]
            const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
            atlas[o] = pr; atlas[o + 1] = pg; atlas[o + 2] = pb; atlas[o + 3] = 255
          }
        }
      }
    }
    if (badgeImg && badgeSpot) {
      const rx = Math.ceil(badgeSpot.sizePx * 0.62), ry = Math.ceil(badgeSpot.sizePy * 0.62)
      const cx0 = Math.max(0, Math.floor(badgeSpot.cx - rx)), cx1 = Math.min(W - 1, Math.ceil(badgeSpot.cx + rx))
      const cy0 = Math.max(0, Math.floor(badgeSpot.cy - ry)), cy1 = Math.min(H - 1, Math.ceil(badgeSpot.cy + ry))
      for (let y = cy0; y <= cy1; y++) {
        const dy = (y + 0.5 - badgeSpot.cy) / Math.max(1, ry)
        for (let x = cx0; x <= cx1; x++) {
          const dx = (x + 0.5 - badgeSpot.cx) / Math.max(1, rx)
          if (dx * dx + dy * dy > 1) continue
          const t = y * W + x
          if (cls[t] !== GLASS && cls[t] !== LAMP && cls[t] !== NONE) {
            const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
            atlas[o + 3] = 0
          }
        }
      }
      stampAtlasBadge(atlas, DETAIL_SIZE[0], name, W, H, badgeImg, badgeSpot.cx, badgeSpot.cy, badgeSpot.sizePx, badgeSpot.sizePy)
    }

    classes[name] = { W, H, cls, wells: name === 'right' || name === 'left' ? wells : [] }

    // Write lamp (R) and pane (G) coverage map at `LAMPS`.
    for (let cy = 0; cy < H / T; cy++) {
      for (let cx = 0; cx < W / T; cx++) {
        let lamp = 0, pane = 0
        for (let b = 0; b < T; b++) for (let a = 0; a < T; a++) {
          const k = cls[(cy * T + b) * W + cx * T + a]
          if (k === LAMP) lamp++
          else if (k === GLASS) pane++
        }
        const o = ((LAMPS[1] + sy / T + cy) * DETAIL_SIZE[0] + LAMPS[0] + sx / T + cx) * 4
        atlas[o] = Math.round((lamp / (T * T)) * 255)
        atlas[o + 1] = Math.round((pane / (T * T)) * 255)
        atlas[o + 3] = 255
      }
    }
  }

  // 4. Rebase shell cells to agree with the 5-view classification (symmetric L/R) + carve recessed wheel wells.
  const rebased = rebaseBakedCells(kinds, size, classes, paintKind)

  const writeDepths = (cells) => {
    const first = (n, cell) => { for (let t = 0; t < n; t++) if (cells[cell(t)]) return t; return 255 }
    const VIEW = {
      right: [w, h, (u, v) => first(d, (t) => (v * d + d - 1 - t) * w + u)],
      left: [w, h, (u, v) => first(d, (t) => (v * d + t) * w + u)],
      top: [w, d, (u, v) => first(h, (t) => ((h - 1 - t) * d + v) * w + u)],
      front: [d, h, (u, v) => first(w, (t) => (v * d + u) * w + w - 1 - t)],
      rear: [d, h, (u, v) => first(w, (t) => (v * d + u) * w + t)],
    }
    for (const [name, [U, V, depth]] of Object.entries(VIEW)) {
      const [sx, sy] = SLOTS[name]
      for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) {
        atlas[((LAMPS[1] + sy / T + v) * DETAIL_SIZE[0] + LAMPS[0] + sx / T + u) * 4 + 2] = Math.min(255, depth(u, v))
      }
    }
  }
  const pictureOf = (cells) => { writeDepths(cells); return writePng(DETAIL_SIZE[0], DETAIL_SIZE[1], atlas) }

  return {
    kinds: rebased.kinds,
    counts: rebased.counts,
    wells,
    paintKind,
    paintRgb,
    pictureOf,
    // Each view's classes beside its colour and PBR texels, for checks (test/bake-mesh.mjs).
    views: Object.fromEntries(VIEW_NAMES.map((name) => [name, { W: classified[name].W, H: classified[name].H, cls: classified[name].cls, rgba: classified[name].rgba, mr: classified[name].mr }])),
  }
}

/**
 * Colours outside surface voxels from the 5-view material classification (symmetric L/R) and carves recessed wheel
 * arch wells around the tyres while leaving the tyre cylinders intact for `wheels.ts` `carveWheelWells`.
 */
function rebaseBakedCells(kinds, [w, h, d], classes, paintKind) {
  // Initialize every solid voxel to `paintKind` (never leaving `bake.rs`'s light-grey placeholder `1420` on
  // downward-facing mirror undersides, A-pillar overhangs, or headlight rims where 5-view weights sum near zero).
  const out = new Uint16Array(kinds.length)
  for (let i = 0; i < kinds.length; i++) if (kinds[i]) out[i] = paintKind
  const GLASS_KIND = MAT_GLASS | (14 << 8)
  const TRIM_KIND = MAT_PLASTER | (14 << 8)
  const LINING_KIND = MAT_ROOFING | (14 << 8)
  const HEAD_LAMP = MAT_LAMP | (1 << 8)
  const TAIL_LAMP = MAT_LAMP | ((16 + 0 * 10 + 4) << 8)
  const counts = { paint: 0, glass: 0, lamp: 0, trim: 0, arch: 0, well: 0 }

  // Outside air flood.
  const W = w + 2, D = d + 2, Hh = h + 2, sy = W * D, N = W * D * Hh
  const solid = new Uint8Array(N), air = new Uint8Array(N), queue = new Int32Array(N)
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    if (kinds[(y * d + z) * w + x]) solid[((y + 1) * D + z + 1) * W + x + 1] = 1
  }
  let head = 0, tail = 0
  queue[tail++] = 0; air[0] = 1
  while (head < tail) {
    const i = queue[head++], x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / sy)
    for (const [ok, j] of [[x > 0, i - 1], [x < W - 1, i + 1], [z > 0, i - W], [z < D - 1, i + W], [y > 0, i - sy], [y < Hh - 1, i + sy]]) {
      if (ok && !solid[j] && !air[j]) { air[j] = 1; queue[tail++] = j }
    }
  }
  const outside = (x, y, z) => x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d || air[((y + 1) * D + z + 1) * W + x + 1] === 1

  // Compute view class shares per outside cell.
  const shares = new Map(), R = 3
  const sampleView = (name, u, v, wt, into) => {
    const c = classes[name]
    let glass = 0, total = 0
    for (let b = 0; b < T; b++) for (let a = 0; a < T; a++) {
      const pu = u * T + a, pv = v * T + b
      if (pu >= c.W || pv >= c.H) continue
      const k = c.cls[pv * c.W + pu]
      if (k === NONE) continue
      total++
      into[4] += wt / 16
      into[k === PAINT ? 0 : k === GLASS ? 1 : k === LAMP ? 2 : 3] += wt / 16
      if (k === GLASS) glass++
    }
    if (wt > into[6] && total > 0) { into[6] = wt; into[5] = glass / 16 }
  }

  // First-hit side depths so a protruding wing mirror never projects its red paint onto the side-window corner behind it!
  const firstLeft = new Int16Array(w * h).fill(d), firstRight = new Int16Array(w * h).fill(d)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    for (let t = 0; t < d; t++) if (kinds[(y * d + t) * w + x]) { firstLeft[y * w + x] = t; break }
    for (let t = 0; t < d; t++) if (kinds[(y * d + (d - 1 - t)) * w + x]) { firstRight[y * w + x] = t; break }
  }
  const behindMirror = new Uint8Array(w * h * d)

  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = (y * d + z) * w + x
    if (!kinds[i]) continue
    if (!(outside(x - 1, y, z) || outside(x + 1, y, z) || outside(x, y - 1, z) || outside(x, y + 1, z) || outside(x, y, z - 1) || outside(x, y, z + 1))) continue
    let nx = 0, ny = 0, nz = 0
    for (let b = -R; b <= R; b++) for (let c = -R; c <= R; c++) for (let a = -R; a <= R; a++) {
      if (outside(x + a, y + b, z + c)) { nx += a; ny += b; nz += c }
    }
    const l = Math.hypot(nx, ny, nz)
    if (l < 1e-6) continue
    nx /= l; ny /= l; nz /= l
    const wt = [Math.abs(nz) ** 6, Math.max(ny, 0) ** 6, Math.max(nx, 0) ** 6, Math.max(-nx, 0) ** 6]
    const sum = wt[0] + wt[1] + wt[2] + wt[3]
    if (sum < 1e-4) continue
    const s = new Float32Array(7)
    const sideDepth = nz > 0 ? d - 1 - z : z
    const firstSide = nz > 0 ? firstRight[y * w + x] : firstLeft[y * w + x]
    const occludedSide = y >= h * 0.48 && Math.abs(nz) > 0.35 && sideDepth > firstSide + 3
    if (occludedSide) behindMirror[i] = 1
    if (wt[0] / sum > 0.02 && !occludedSide) sampleView(nz > 0 ? 'right' : 'left', x, y, wt[0] / sum, s)
    if (wt[1] / sum > 0.02) sampleView('top', x, z, wt[1] / sum, s)
    if (wt[2] / sum > 0.02) sampleView('front', z, y, wt[2] / sum, s)
    if (wt[3] / sum > 0.02) sampleView('rear', z, y, wt[3] / sum, s)
    shares.set(i, s)
  }

  const both = (i) => {
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    const own = shares.get(i), other = shares.get((y * d + (d - 1 - z)) * w + x)
    return other ? own.map((v, k) => (v + other[k]) / 2) : own
  }

  // Assign cell kinds: glass ONLY when wholly inside the pane (so the black frit band covers the voxel edge!),
  // lamp ONLY when > 85% lamp, paint whenever any paint shows, else matte dark trim.
  for (const [i] of shares) {
    if (behindMirror[i]) { out[i] = TRIM_KIND; counts.trim++; continue }
    const s = both(i)
    if (s[4] < 0.35) { out[i] = paintKind; counts.paint++; continue }
    const x = i % w
    if (s[5] >= 0.96 && s[1] >= 0.90 * s[4]) {
      out[i] = GLASS_KIND
      counts.glass++
    } else if (s[2] >= 0.85 * s[4]) {
      out[i] = x >= w * 0.5 ? HEAD_LAMP : TAIL_LAMP
      counts.lamp++
    } else if (s[0] > 0.04 * s[4]) {
      out[i] = paintKind
      counts.paint++
    } else {
      out[i] = TRIM_KIND
      counts.trim++
    }
  }

  // Wheel arch lining + recessed wheel wells (exact same contract as sf/detail.mjs).
  const wheelHits = (x, y) => {
    let n = 0
    for (const c of [classes.left, classes.right]) {
      for (let q = 0; q < T * T; q++) {
        if (c.cls[(y * T + (q >> 2)) * c.W + x * T + (q & 3)] === WHEEL) n++
      }
    }
    return n
  }
  for (const i of shares.keys()) {
    const x = i % w, y = Math.floor(i / (w * d))
    if (out[i] === GLASS_KIND || (out[i] & 15) === MAT_LAMP) continue
    if (wheelHits(x, y) >= 2 * T * T - 2) {
      out[i] = LINING_KIND
      counts.arch++
    }
  }
  // Ensure underbody cells (y <= 5) are dark roofing lining too so no red shows underneath.
  for (let y = 0; y <= Math.min(5, h - 1); y++) {
    for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = (y * d + z) * w + x
      if (out[i] && out[i] !== GLASS_KIND && (out[i] & 15) !== MAT_LAMP && !outside(x, y + 1, z)) {
        if (outside(x, y - 1, z)) out[i] = LINING_KIND
      }
    }
  }

  // Line the entire recessed wheel-well pocket as dark roofing lining so ZERO red paint slivers peek behind the 3D
  // tyres, and only carve the arch gap strictly above the lower bumper valance (`y >= wl.ground + 5` and
  // `d2 <= (wl.r * 1.13)^2`) so we never slice a dangling vertical red flap off the lower front bumper!
  const DEEP = 13, cut = new Set()
  for (const wl of classes.right.wells ?? []) {
    const wx = Math.floor(wl.x), wy = Math.floor(wl.y)
    let face = 0
    while (face < d / 2 && !out[(wy * d + face) * w + wx]) face++
    const Rw = Math.ceil(wl.r * 1.35)
    for (let y = 0; y <= Math.min(h - 1, wy + Rw); y++) {
      for (let x = Math.max(0, wx - Rw); x <= Math.min(w - 1, wx + Rw); x++) {
        const d2 = (x + 0.5 - wl.x) ** 2 + (y + 0.5 - wl.y) ** 2
        const hits = wheelHits(x, y)
        if (hits >= T * T || d2 <= (wl.r + 1.8) ** 2) {
          for (let t = 0; t < face + DEEP + 4 && t < d / 2; t++) {
            for (const z of [t, d - 1 - t]) {
              const i = (y * d + z) * w + x
              if (out[i] && out[i] !== GLASS_KIND && (out[i] & 15) !== MAT_LAMP && (hits >= 2 * T * T - 6 || t > face + 1 || d2 <= (wl.r + 1.2) ** 2)) {
                out[i] = LINING_KIND
              }
            }
          }
        }
        if (y < wl.ground + 5 || d2 <= (wl.r + 0.5) ** 2 || d2 > (wl.r * 1.13) ** 2 || hits < 2 * T * T) continue
        for (let t = 0; t < face + DEEP && t < d / 2; t++) {
          for (const z of [t, d - 1 - t]) {
            const i = (y * d + z) * w + x
            if (out[i]) cut.add(i)
          }
        }
      }
    }
  }
  for (const i of cut) out[i] = 0
  for (const i of cut) {
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
      const px = x + a, py = y + b, pz = z + c
      if (px < 0 || py < 0 || pz < 0 || px >= w || py >= h || pz >= d) continue
      const j = (py * d + pz) * w + px
      if (out[j] && !shares.has(j) && out[j] !== GLASS_KIND && (out[j] & 15) !== MAT_LAMP) out[j] = LINING_KIND
      else if (!out[j] && !cut.has(j) && Math.abs(a) + Math.abs(b) + Math.abs(c) === 1 && !outside(px, py, pz)) out[j] = LINING_KIND
    }
  }
  counts.well = cut.size
  return { kinds: out, counts }
}

// ── Runs & roles encoding (matching sf/cars.mjs) ──

const leb = (bytes, v) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
function runsOf(cells) {
  const kinds = [0], index = new Map([[0, 0]]), bytes = []
  for (let i = 0; i < cells.length;) {
    const k = cells[i]
    let j = i + 1
    while (j < cells.length && cells[j] === k) j++
    if (!index.has(k)) { index.set(k, kinds.length); kinds.push(k) }
    leb(bytes, j - i); leb(bytes, index.get(k))
    i = j
  }
  if (kinds.length > 256) throw new Error(`${kinds.length} kinds: a palette holds 255`)
  return { palette: kinds, runs: Buffer.from(bytes).toString('base64') }
}

const matOf = (k) => k & 15
const colOf = (k) => (k >> 8) & 255
const darkRubber = (k) => matOf(k) === MAT_ROOFING && colOf(k) >= 13 && colOf(k) <= 15
const rolesOf = (pal, isPaint) => pal.map((k) => !k ? '' : matOf(k) === MAT_GLASS ? 'glass' : matOf(k) === MAT_LAMP ? 'lamp' : isPaint(k) ? 'paint' : darkRubber(k) ? 'tyre' : 'trim')
const repaint = (pal, isPaint, name, shift = 0) => pal.map((k) => (k && isPaint(k) ? matOf(k) | (COLOURS[name](Math.max(0, Math.min(14, lightOf(k) + (name === 'black' ? 0 : shift)))) << 8) : k))
function shiftOf(cells, isPaint) {
  const n = new Map()
  for (const k of cells) if (k && isPaint(k)) n.set(k, (n.get(k) ?? 0) + 1)
  const top = [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0]
  return top === undefined ? 0 : 8 - lightOf(top)
}

/**
 * Clears opaque interior lining (`depth > 1`, not touching outside air) directly behind sloped `GLASS` panes so
 * looking out the windscreen (`seat` view) or through the rear/side glass shows ZERO dark stair-step backing,
 * then seals any diagonal glass corner leaks with `GLASS` so the cabin stays watertight.
 */
function clearGlassBacking(kinds, size, isPaint) {
  const [w, h, d] = size
  const out = Uint16Array.from(kinds)
  const air = outsideAir(out, size)
  const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d ? 0 : out[(y * d + z) * w + x])
  const touchesAir6 = (x, y, z) => {
    for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const px = x + a, py = y + b, pz = z + c
      if (px < 0 || py < 0 || pz < 0 || px >= w || py >= h || pz >= d || air[(py * d + pz) * w + px]) return true
    }
    return false
  }
  const GLASS_KIND = MAT_GLASS | (14 << 8)
  const toClear = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = (y * d + z) * w + x, k = out[i]
    if (!k || (k & 15) === MAT_GLASS || (k & 15) === MAT_LAMP) continue
    // Only consider interior backing cells (not on the exterior 6-face skin).
    if (touchesAir6(x, y, z)) continue
    // Check Chebyshev radius-2 neighborhood (matching `hollowShell(deep = 2)`!): if within 2 cells of GLASS
    // and NOT 6-adjacent to a non-glass exterior skin cell, clear it so zero floating venetian-blind slats remain!
    let nearGlass = false, backsOpaqueSkin = false
    for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
      if (!dx && !dy && !dz) continue
      const nk = at(x + dx, y + dy, z + dz)
      if (!nk) continue
      if ((nk & 15) === MAT_GLASS) nearGlass = true
      else if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) === 1 && touchesAir6(x + dx, y + dy, z + dz)) backsOpaqueSkin = true
    }
    if (nearGlass && !backsOpaqueSkin) toClear.push(i)
  }
  for (const i of toClear) out[i] = 0
  // Second pass: remove any orphaned interior lining specks or detached dark slivers protruding behind glass.
  for (let pass = 0; pass < 3; pass++) {
    const stray = []
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = (y * d + z) * w + x, k = out[i]
      if (!k || (k & 15) === MAT_GLASS || (k & 15) === MAT_LAMP || touchesAir6(x, y, z)) continue
      let fn = 0, glassN = 0
      for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const nk = at(x + a, y + b, z + c)
        if (nk) { fn++; if ((nk & 15) === MAT_GLASS) glassN++ }
      }
      if (fn <= 2 || glassN >= 3) stray.push(i)
    }
    for (const i of stray) out[i] = 0
  }
  // Seal any diagonal corner leaks across sloped single-cell glass with GLASS (keeping the cabin 100% shut).
  sealLeaks(out, size, (k) => (k & 15) === MAT_GLASS || isPaint(k))
  // Turn any newly sealed cell adjacent to glass into GLASS so no opaque plug appears in the middle of a pane.
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = (y * d + z) * w + x
    if (out[i] && !kinds[i] && (out[i] & 15) !== MAT_GLASS) {
      let glassN = 0
      for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        if ((at(x + a, y + b, z + c) & 15) === MAT_GLASS) glassN++
      }
      if (glassN >= 2) out[i] = GLASS_KIND
    }
  }
  // Seal solid matte-black cowl / engine-bay firewall directly beneath the front windscreen base across the full
  // curved width (left A-pillar to right A-pillar) up to the exterior hood crest height `hoodTopY`, so driver-seat
  // views never see through gaps between the clipped interior dashboard and the base of the hood/windscreen.
  const LINING_KIND = MAT_ROOFING | (14 << 8)
  const airPre = outsideAir(out, size)
  let wsBaseY = h, wsFootX = Math.floor(w * 0.68)
  const zMid0 = Math.floor(d * 0.30), zMid1 = Math.floor(d * 0.70)
  for (let y = Math.floor(h * 0.56); y < Math.floor(h * 0.88); y++) {
    for (let z = zMid0; z <= zMid1; z++) {
      for (let x = Math.floor(w * 0.52); x <= Math.floor(w * 0.82); x++) {
        if ((out[(y * d + z) * w + x] & 15) === MAT_GLASS) {
          if (y < wsBaseY) { wsBaseY = y; wsFootX = x }
          else if (y === wsBaseY && x > wsFootX) wsFootX = x
        }
      }
    }
  }
  if (wsBaseY < h - 4) {
    // Measure exterior hood crest height just ahead of the windscreen foot (at car midline).
    let hoodTopY = wsBaseY
    for (let x = Math.min(w - 4, wsFootX + 4); x <= Math.min(w - 4, wsFootX + 20); x++) {
      for (let y = Math.min(h - 2, wsBaseY + 6); y >= Math.max(2, wsBaseY - 4); y--) {
        const k = out[(y * d + (d >> 1)) * w + x]
        if (k && (k & 15) !== MAT_GLASS) { if (y > hoodTopY) hoodTopY = y; break }
      }
    }
    // Never rise into the driver's forward road sightline (cap at wsBaseY + 2).
    const cowlTopY = Math.min(wsBaseY + 2, hoodTopY)
    const midZ = d >> 1
    const centerHalfZ = Math.max(4, Math.round(d * 0.11))
    const backCenter = Math.max(3, Math.round(w * 0.038))
    const backWing = Math.max(5, Math.round(w * 0.074))
    const minWheelClearX = Math.floor(w * 0.65)
    const x1 = Math.min(w - 3, wsFootX + 3)
    const y0 = Math.max(2, cowlTopY - Math.max(4, Math.round(h * 0.12)))
    for (let z = 2; z < d - 2; z++) {
      // Stay cleanly in front of the center CarPlay screen and steering wheel while reaching further back along the
      // curved outer windshield wings.
      const nearCenter = Math.abs(z - midZ) <= centerHalfZ
      const x0 = Math.max(minWheelClearX, wsFootX - (nearCenter ? backCenter : backWing))
      const yMax = nearCenter ? Math.max(y0, cowlTopY - 1) : cowlTopY
      for (let y = y0; y <= yMax; y++) {
        for (let x = x0; x <= x1; x++) {
          const i = (y * d + z) * w + x
          if (!out[i] && !airPre[i]) {
            out[i] = LINING_KIND
          } else if (y < cowlTopY && x >= Math.max(minWheelClearX, wsFootX - backWing) && x <= wsFootX + 6 && (out[i] & 15) === MAT_GLASS) {
            // Lower cowl cells tucked strictly below the hood crest belong to the opaque wiper cowl, not see-through glass.
            out[i] = LINING_KIND
          }
        }
      }
    }
  }
  // Apply uniform automotive glass tinting per pane using the smooth outward air normal (R = 3) rather than 1-voxel
  // immediate stair neighbors: checking `open(x+1)` vs `open(y+1)` per cell caused sloped windscreens and fastback
  // rear windows to alternate between light front-open cells (step 10) and pitch-black top-open cells (step 14) on
  // every horizontal voxel row ("Venetian-blind" banding).
  const airNow = outsideAir(out, size)
  const open = (x, y, z) => x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d || airNow[(y * d + z) * w + x] === 1
  const Rg = 3
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = (y * d + z) * w + x
    if ((out[i] & 15) !== MAT_GLASS) continue
    let nx = 0, ny = 0, nz = 0
    for (let b = -Rg; b <= Rg; b++) for (let c = -Rg; c <= Rg; c++) for (let a = -Rg; a <= Rg; a++) {
      if (open(x + a, y + b, z + c)) { nx += a; ny += b; nz += c }
    }
    const l = Math.hypot(nx, ny, nz) || 1
    nx /= l; ny /= l; nz /= l
    const step = Math.abs(nz) > 0.45 ? 12 : nx > 0.20 ? 10 : nx < -0.18 ? 11 : ny > 0.75 ? 14 : 12
    out[i] = MAT_GLASS | ((1 + step) << 8)
  }
  return out
}

/**
 * Promotes outside cells to GLASS or LAMP using a `detailOf` atlas's `LAMPS` coverage map (used in Mode A when an
 * untextured geometry GLB starts with zero glass/lamp voxels).
 */
function applyAtlasMaterials(kinds, [w, h, d], rgba) {
  const out = Uint16Array.from(kinds)
  const air = outsideAir(out, [w, h, d])
  const outAir = (x, y, z) => x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d || air[(y * d + z) * w + x] === 1
  const GLASS_KIND = MAT_GLASS | (14 << 8)
  const HEAD_LAMP = MAT_LAMP | (1 << 8)
  const TAIL_LAMP = MAT_LAMP | ((16 + 0 * 10 + 4) << 8)
  const sampleMap = (name, u, v) => {
    const [sx, sy] = SLOTS[name]
    const o = ((LAMPS[1] + sy / T + v) * DETAIL_SIZE[0] + LAMPS[0] + sx / T + u) * 4
    return [rgba[o] / 255, rgba[o + 1] / 255]
  }
  const R = 3
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = (y * d + z) * w + x
    if (!out[i]) continue
    if (!(outAir(x - 1, y, z) || outAir(x + 1, y, z) || outAir(x, y - 1, z) || outAir(x, y + 1, z) || outAir(x, y, z - 1) || outAir(x, y, z + 1))) continue
    let nx = 0, ny = 0, nz = 0
    for (let b = -R; b <= R; b++) for (let c = -R; c <= R; c++) for (let a = -R; a <= R; a++) {
      if (outAir(x + a, y + b, z + c)) { nx += a; ny += b; nz += c }
    }
    const l = Math.hypot(nx, ny, nz)
    if (l < 1e-6) continue
    nx /= l; ny /= l; nz /= l
    const wt = [Math.abs(nz) ** 6, Math.max(ny, 0) ** 6, Math.max(nx, 0) ** 6, Math.max(-nx, 0) ** 6]
    const sum = wt[0] + wt[1] + wt[2] + wt[3]
    if (sum < 1e-4) continue
    let lamp = 0, pane = 0, maxWt = 0, maxPane = 0
    const acc = (name, u, v, wv) => {
      if (wv <= 0.02) return
      const [lm, pn] = sampleMap(name, u, v)
      lamp += wv * lm; pane += wv * pn
      if (wv > maxWt) { maxWt = wv; maxPane = pn }
    }
    acc(nz > 0 ? 'right' : 'left', x, y, wt[0] / sum)
    acc('top', x, z, wt[1] / sum)
    acc('front', z, y, wt[2] / sum)
    acc('rear', z, y, wt[3] / sum)
    if (maxPane >= 0.96 && pane >= 0.88) out[i] = GLASS_KIND
    else if (lamp >= 0.85) out[i] = x >= w * 0.5 ? HEAD_LAMP : TAIL_LAMP
  }
  return out
}

// ── Automatic cabin seats & eye placement from baked shell ──

function computeCabinSeatsAndEye(kinds, [w, h, d], per) {
  // Find highest roof cell along the cabin middle, and measure actual cabin body width at beltline/window height
  // (excluding protruding wing mirrors so the driver's eye sits centered behind the steering wheel, NEVER jammed
  // against the left A-pillar!).
  const midZ = d >> 1
  let roofY = 0
  for (let x = Math.floor(w * 0.30); x < Math.floor(w * 0.65); x++) {
    for (let y = h - 1; y >= 0; y--) {
      if (kinds[(y * d + midZ) * w + x]) { if (y > roofY) roofY = y; break }
    }
  }
  const roofBodyY = roofY / per // in 10 cm body cells
  const bodyW = w / per
  const midBodyZ = (d / per) * 0.5
  // Measure cabin inner width around x = 0.45*w (behind wing mirrors) at 70% roof height.
  const xProbe = Math.floor(w * 0.45), yProbe = Math.floor(roofY * 0.72)
  let cabZ0 = d, cabZ1 = 0
  for (let z = 0; z < d; z++) {
    if (kinds[(yProbe * d + z) * w + xProbe]) {
      if (z < cabZ0) cabZ0 = z
      if (z > cabZ1) cabZ1 = z
    }
  }
  const cabHalfSpan = cabZ1 > cabZ0 ? ((cabZ1 - cabZ0) / per) * 0.5 : (d / per) * 0.36
  // Place driver seat & eye at the real front-seat station (~54% length, matching kept shelf cars) and ~42% of cabin
  // half-width left of centerline, clear of the left A-pillar while keeping the entire center CarPlay display comfortably
  // inside both 16:9 and 16:10 viewports.
  const latOff = Math.max(3.35, Math.min(3.55, cabHalfSpan * 0.46))
  const seatX = +(bodyW * 0.54).toFixed(2)
  const eyeY = +(roofBodyY - 3.10).toFixed(3)
  const seatY = +(Math.max(2.6, eyeY - 7.3)).toFixed(2)
  const leftZ = +(midBodyZ - latOff).toFixed(2)
  const rightZ = +(midBodyZ + latOff).toFixed(2)
  const eyeX = +(seatX - 0.45).toFixed(3)
  const eyeZ = +(leftZ + 0.08).toFixed(3)
  return {
    seats: [[seatX, seatY, leftZ], [seatX, seatY, rightZ]],
    eye: [eyeX, eyeY, eyeZ],
  }
}

// ── Main GLB-to-library-car pipeline ──

export function bakeGlbToCar(opts) {
  const {
    glbPath,
    id,
    name = id,
    kind = 'car',
    long = 184,
    pad = 2,
    fitTall = 0,
    fitWide = 0,
    flipFront = false,
    symmetrize = true,
    bilateralIters = 3,
    creaseCos = 0.72,
    sheetPath = '',
    matsPath = '',
    cabin = 'saloon',
    wheels = WHEEL_PRESETS[cabin] ?? WHEEL_PRESETS.saloon,
    colours = ['white', 'black', 'red', 'navy', 'silver'],
    badges = true,
    brand = brandForCar(id),
    preferSheet = false,
    tail,
    panoramicRoof = true,
  } = opts

  const t0 = performance.now()
  const glb = readGlb(readFileSync(glbPath))
  const baked = wasmBakeMesh(glb.verts, glb.indices, {
    long,
    pad,
    fitTall,
    fitWide,
    flipFront,
    symmetrize,
    bilateralIters,
    creaseCos,
  })
  if (!baked) throw new Error('wasmBakeMesh failed (core.wasm not loaded or invalid mesh)')

  const [w, h, d] = baked.size
  const per = 4
  const origCells = Uint16Array.from(baked.cells)
  let outsideKinds = Uint16Array.from(baked.cells)
  let outsideSurface = Uint32Array.from(baked.surface)
  let detailPng = null
  let wells = []
  let paintKind = MAT_STEEL | (8 << 8)
  let detailStats = null
  let viewStats = null

  const useModeA = sheetPath && matsPath && existsSync(sheetPath) && existsSync(matsPath) && (preferSheet || !glb.baseTex)
  if (useModeA) {
    // Mode A: External 5-view sheet + material map (fallback for untextured high-res geometry GLBs).
    const groundRow = (() => {
      for (let y = 0; y < Math.floor(h * 0.25); y++) {
        let cnt = 0
        for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if (outsideKinds[(y * d + z) * w + x]) cnt++
        if (cnt > 20) return y
      }
      return 0
    })()
    const findX = (x0, x1) => {
      let sx = 0, n = 0
      for (let x = x0; x < x1; x++) for (let y = groundRow; y <= groundRow + 2; y++) for (let z = 0; z < d; z++) {
        if (outsideKinds[(y * d + z) * w + x]) { sx += x; n++ }
      }
      return n ? sx / n : (x0 + x1) * 0.5
    }
    const rEst = h * 0.205
    wells = [
      { x: findX(Math.floor(w * 0.08), Math.floor(w * 0.45)), y: groundRow + rEst, r: rEst, ground: groundRow },
      { x: findX(Math.floor(w * 0.55), Math.floor(w * 0.92)), y: groundRow + rEst, r: rEst, ground: groundRow },
    ]
    const feetX = [wells[0].x, wells[1].x]
    const isPaintRaw = paintOf(outsideKinds)
    const sheet = readPng(readFileSync(sheetPath)), mats = readPng(readFileSync(matsPath))
    const made = detailOf({ kinds: outsideKinds, size: baked.size, sheet, mats, paint: isPaintRaw, feet: feetX, badges, brand, tail })
    outsideKinds = made.kinds
    paintKind = MAT_STEEL | (matchPaletteColour(made.body) << 8)
    // Restore any solid body cells `detailOf` carved away outside the upper wheel arch cavities (e.g. lower front
    // bumper valance or cowl notches from the old bench-fin cutter) so the watertight GLB silhouette stays intact,
    // and ensure a solid dark underbody floor between axles so far-side wheel arches never peek under the rocker.
    const LINING_KIND = MAT_ROOFING | (14 << 8)
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = (y * d + z) * w + x
      if (!origCells[i] || outsideKinds[i]) continue
      let inArchGap = false
      for (const wl of wells) {
        const d2 = (x + 0.5 - wl.x) ** 2 + (y + 0.5 - wl.y) ** 2
        if (y >= wl.ground + 6 && d2 > (wl.r + 0.5) ** 2 && d2 <= (wl.r * 1.14) ** 2) { inArchGap = true; break }
      }
      if (!inArchGap) outsideKinds[i] = y <= groundRow + 5 ? LINING_KIND : paintKind
    }
    // Scrub studio-glare white blobs AND misclassified body-paint trim pasted by `detailOf` onto painted fender
    // ridges, hood, mirrors, front bumper, roof rails, and A-pillars (Mode A external sheet over untextured GLB).
    {
      const rgba = made.rgba
      const AW = DETAIL_SIZE[0]
      const [br, bg, bb] = made.body
      const bodyLum = (0.299 * br + 0.587 * bg + 0.114 * bb) / 255
      const viewSpecs = [
        ['top', SLOTS.top[0], SLOTS.top[1], w * T, d * T],
        ['front', SLOTS.front[0], SLOTS.front[1], d * T, h * T],
        ['rear', SLOTS.rear[0], SLOTS.rear[1], d * T, h * T],
        ['right', SLOTS.right[0], SLOTS.right[1], w * T, h * T],
        ['left', SLOTS.left[0], SLOTS.left[1], w * T, h * T],
      ]
      for (const [vName, sx, sy, vw, vh] of viewSpecs) {
        for (let py = 0; py < vh; py++) for (let px = 0; px < vw; px++) {
          const o = ((sy + py) * AW + sx + px) * 4
          const a = rgba[o + 3]
          if (a < 32) continue
          const lo = ((LAMPS[1] + (sy >> 2) + (py >> 2)) * AW + LAMPS[0] + (sx >> 2) + (px >> 2)) * 4
          const isLamp = rgba[lo] > 128
          const isPane = rgba[lo + 1] > 128
          const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
          const sat = (mx - mn) / Math.max(1, mx)
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
          // Valid glass pane texels in `detail.png` are always dark (`CLEAR = [42,50,56]` or `PANE = [8,10,12]`, lum <= 0.25);
          // any bright white pixel inside a 4x4 pane boundary cell is studio glare along the A-pillar / window frame!
          if (isPane && lum <= 0.30) continue
          if (isLamp) continue
          // Clear misclassified dark-grey body paint on wing mirrors, fenders, and lower front bumper so white/light
          // repaints never show mottled dark grey patches (preserving deep-black recessed grille/intake cavities).
          const bodyDist = Math.hypot(r - br, g - bg, b - bb)
          const inFrontGrille = vName === 'front' && Math.abs(px - vw * 0.5) < vw * 0.25 && py >= vh * 0.14 && py <= vh * 0.58
          const inRearValance = vName === 'rear' && py < vh * 0.24
          const isDarkBodyPaint = bodyLum < 0.38 && bodyDist < 42 && lum > 0.13 && !inFrontGrille && !inRearValance
          if (isDarkBodyPaint) {
            // Keep side window frames & black pillars dark, clear body-coloured mirror caps / bumper cheeks / fenders.
            const inGreenhouse = (vName === 'right' || vName === 'left') && py >= vh * 0.50 && px >= vw * 0.14 && px <= vw * 0.72
            if (!inGreenhouse) { rgba[o + 3] = 0; continue }
          }
          if (vName === 'top') {
            const inBadge = Math.abs(py - vh * 0.5) < 28 && (px > vw * 0.84 || px < vw * 0.12)
            if (!inBadge && lum > 0.44 && sat < 0.26) rgba[o + 3] = 0
          } else if (vName === 'front') {
            const inKidneyOrBadge = Math.abs(px - vw * 0.5) < vw * 0.24 && py >= vh * 0.30 && py <= vh * 0.62
            if (!inKidneyOrBadge && lum > 0.46 && sat < 0.26) {
              rgba[o + 3] = 0
            } else if (!inKidneyOrBadge && py < vh * 0.38 && lum > 0.26 && sat < 0.22) {
              // Scrub grey/silver static on lower front bumper outer fascia so repaints stay crisp.
              rgba[o + 3] = 0
            }
          } else if (vName === 'right' || vName === 'left') {
            if (lum > 0.50 && sat < 0.24) {
              const inWindowTrim = py >= vh * 0.54 && py <= vh * 0.88 && px >= vw * 0.14 && px <= vw * 0.66
              const inLowerSill = py >= vh * 0.12 && py <= vh * 0.24 && px >= vw * 0.24 && px <= vw * 0.74
              if (inWindowTrim || inLowerSill) {
                rgba[o] = 148; rgba[o + 1] = 152; rgba[o + 2] = 158
              } else {
                rgba[o + 3] = 0
              }
            }
          } else if (vName === 'rear') {
            const inBadge = Math.abs(px - vw * 0.5) < 28 && py >= vh * 0.45 && py <= vh * 0.68
            if (!inBadge && lum > 0.54 && sat < 0.22) rgba[o + 3] = 0
          }
        }
      }
    }
    // (The arch gaps cut above keep their baked surface words: the GLB's own arch is open there, so its true surface
    // is the fender lip's, and dropping the words drew the lip as a stair of bare cells. The call that once meant to
    // drop them passed the wrong arguments to page/wheels.ts filterCarvedSurface and dropped nothing.)
    // Re-color default paint cells to matched body paint colour and apply glass/lamp cells from the atlas map.
    const rawPaint = paintOf(origCells)
    for (let i = 0; i < outsideKinds.length; i++) if (outsideKinds[i] && rawPaint(outsideKinds[i])) outsideKinds[i] = paintKind
    outsideKinds = applyAtlasMaterials(outsideKinds, baked.size, made.rgba)
    detailStats = made.counts
    // Hollow shell, clear opaque backing behind sloped glass, & seal pockets.
    const hollow = hollowShell(outsideKinds, baked.size)
    outsideKinds = clearGlassBacking(hollow.kinds, baked.size, (k) => k === paintKind)
    const pockets = fillPockets(outsideKinds, baked.size)
    outsideKinds = pockets.kinds
    detailPng = made.pictureOf(outsideKinds)
  } else if (glb.baseTex) {
    // Mode B: Pure GLB textured bake (zero external sheets!).
    const hasMR = !!glb.mrTex
    const views = wasmBakeRasterViews(
      glb.uvs,
      glb.baseTex.data,
      glb.baseTex.width,
      glb.baseTex.height,
      glb.mrTex?.data ?? new Uint8Array(0),
      glb.mrTex?.width ?? 0,
      glb.mrTex?.height ?? 0,
      T,
    )
    if (!views) throw new Error('wasmBakeRasterViews failed')
    const built = buildDetailFromGlbViews({ kinds: outsideKinds, size: baked.size, views, hasMR, panoramicRoof, badges, brand })
    outsideKinds = built.kinds
    wells = built.wells
    paintKind = built.paintKind
    detailStats = built.counts
    viewStats = built.views
    // (The arch gaps cut above keep their baked surface words: the GLB's own arch is open there, so its true surface
    // is the fender lip's, and dropping the words drew the lip as a stair of bare cells. The call that once meant to
    // drop them passed the wrong arguments to page/wheels.ts filterCarvedSurface and dropped nothing.)
    // Hollow shell behind 2-cell skin, clear opaque backing behind sloped glass, and seal any micro-pockets.
    const hollow = hollowShell(outsideKinds, baked.size)
    outsideKinds = clearGlassBacking(hollow.kinds, baked.size, (k) => k === paintKind)
    const pockets = fillPockets(outsideKinds, baked.size)
    outsideKinds = pockets.kinds
    detailPng = built.pictureOf(outsideKinds)
  } else {
    throw new Error('GLB has no embedded PNG baseColorTexture and no --sheet/--mats were provided')
  }

  const outside = { kinds: outsideKinds, size: baked.size, per, low: [0, 0, 0] }
  const isPaint = (k) => k === paintKind

  // Compute cabin seats & driver eye from the baked shell.
  const { seats, eye } = computeCabinSeatsAndEye(outsideKinds, baked.size, per)

  // Build real `per = 8` (1.25 cm) interior cabin from `sf/cabin.mjs` clipped cleanly inside the baked shell.
  const cabX0 = Math.floor(w * 0.22), cabX1 = Math.ceil(w * 0.78)
  const cabY0 = Math.floor(h * 0.14), cabY1 = Math.ceil(h * 0.92)
  const cabZ0 = Math.floor(d * 0.10), cabZ1 = Math.ceil(d * 0.90)
  const insideSize = [(cabX1 - cabX0) * 2, (cabY1 - cabY0) * 2, (cabZ1 - cabZ0) * 2]
  const insideLow = [cabX0 / per, cabY0 / per, cabZ0 / per]
  const insideEmpty = { kinds: new Uint16Array(insideSize[0] * insideSize[1] * insideSize[2]), size: insideSize, per: 8, low: insideLow }
  const cab = cabinOf(cabin, insideEmpty, outside, { seats, eye })
  const clipped = clipInteriorToShell({ kinds: cab.kinds, size: insideSize, per: 8, low: insideLow }, outside)
  const inside = { kinds: clipped.kinds, size: insideSize, per: 8, low: insideLow }

  // Inject real internal mechanical chassis, crash beams, firewall, pillars, and powertrain hardware (#584).
  const resolvedPowertrain = opts.powertrain ?? (id === 'saloon' || cabin === 'saloon' ? 'electric' : 'combustion')
  const mech = buildMechanicalInterior(outsideKinds, baked.size, {
    powertrain: resolvedPowertrain,
    wells,
    cabin: { seats, eye, per, low: [0, 0, 0] },
    avoidKind: paintKind,
  })
  outsideKinds = mech.kinds

  // Build 4-foot vehicle motor with detected wheel hubs and archetype handling.
  const rearW = wells[0], frontW = wells[1]
  // Find outer tyre Z track on each side.
  let zMin = d, zMax = 0
  const wyInt = Math.round(frontW.y)
  const fxInt = Math.round(frontW.x)
  for (let z = 0; z < d; z++) {
    for (let dx = -2; dx <= 2; dx++) {
      const x = Math.max(0, Math.min(w - 1, fxInt + dx))
      if (outsideKinds[(wyInt * d + z) * w + x]) {
        if (z < zMin) zMin = z
        if (z > zMax) zMax = z
      }
    }
  }
  const footZLeft = +((zMin + 4) / per).toFixed(2)
  const footZRight = +((zMax - 4) / per).toFixed(2)
  const footY = +((frontW.y) / per).toFixed(2)
  const footReach = +Math.max(5.5, (frontW.r + 6.5) / per).toFixed(2)
  const frontX = +(frontW.x / per).toFixed(2)
  const rearX = +(rearW.x / per).toFixed(2)

  const arch = HANDLING[cabin] ?? HANDLING.saloon
  const motor = {
    front: 0,
    grip: arch.grip,
    power: arch.power,
    top: arch.top,
    steer: arch.steer,
    hover: 0,
    lift: 0,
    upright: 0,
    turns: 0,
    jump: 0,
    tough: arch.tough,
    feet: [
      { at: [frontX, footY, footZLeft], reach: footReach, steers: true, drives: false },
      { at: [frontX, footY, footZRight], reach: footReach, steers: true, drives: false },
      { at: [rearX, footY, footZLeft], reach: footReach, steers: false, drives: true },
      { at: [rearX, footY, footZRight], reach: footReach, steers: false, drives: true },
    ],
    wheels,
  }

  // Coarse physics body (`per = 1`) and far LODs (`per = 2`, `per = 1`).
  const bodyCoarse = coarser(outsideKinds, baked.size, 4)
  const lod2 = coarser(outsideKinds, baked.size, 2)
  const lod1 = bodyCoarse

  const body = runsOf(bodyCoarse.kinds)
  body.roles = rolesOf(body.palette, isPaint)

  const surfaceB64 = encodeSurface(outsideSurface)
  const cabSurface = cab.laid > 0 && cab.surfaceOf ? cab.surfaceOf(inside.kinds) : null
  const cabSurfaceB64 = cabSurface?.length ? encodeSurface(cabSurface) : ''
  const looks = [
    { size: baked.size, per: 4, low: [0, 0, 0], ...runsOf(outsideKinds), surface: surfaceB64 },
    ...(cab.laid > 0 ? [{ size: inside.size, per: 8, low: inside.low, ...runsOf(inside.kinds), ...(cabSurfaceB64 ? { surface: cabSurfaceB64 } : {}) }] : []),
    { size: lod2.size, per: 2, low: [0, 0, 0], ...runsOf(lod2.kinds) },
    { size: lod1.size, per: 1, low: [0, 0, 0], ...runsOf(lod1.kinds) },
  ]
  for (const l of looks) l.roles = rolesOf(l.palette, isPaint)

  const shift = shiftOf(outsideKinds, isPaint)
  const variants = colours.map((c) => ({
    name: c,
    body: repaint(body.palette, isPaint, c, shift),
    looks: looks.map((l) => repaint(l.palette, isPaint, c, shift)),
  }))

  const record = {
    name,
    kind,
    size: bodyCoarse.size,
    body,
    motor,
    controls: 'drive',
    seats,
    eye,
    looks,
    variants,
    ...(detailPng ? { detail: { size: DETAIL_SIZE, png: detailPng.toString('base64') } } : {}),
  }

  return {
    record,
    stats: {
      ms: +(performance.now() - t0).toFixed(0),
      size: baked.size,
      bodySize: bodyCoarse.size,
      metrics: baked.metrics,
      surfaceCorners: outsideSurface.length / 2,
      surfaceBytes: surfaceB64.length,
      detailBytes: detailPng?.length ?? 0,
      cabinCells: cab.laid,
      cabinClipped: clipped.clipped,
      chassisCells: mech.added,
      wells,
      detail: detailStats,
      views: viewStats,
    },
  }
}

/** Writes a baked car JSON and merges/updates `index.json` in `outDir`. */
export function writeBakedCar(outDir, id, record) {
  mkdirSync(outDir, { recursive: true })
  const body = JSON.stringify(record)
  writeFileSync(join(outDir, `${id}.json`), body)
  const entry = {
    id,
    name: record.name,
    kind: record.kind,
    size: record.size,
    front: record.motor?.front ?? 0,
    variants: record.variants.map((v) => v.name),
    path: `${id}.json`,
    bytes: Buffer.byteLength(body),
    sha256: createHash('sha256').update(body).digest('hex'),
  }
  const indexPath = join(outDir, 'index.json')
  let index = { version: 1, cars: [] }
  if (existsSync(indexPath)) {
    try { index = JSON.parse(readFileSync(indexPath, 'utf8')) } catch {}
  }
  index.cars = (index.cars ?? []).filter((c) => c.id !== id)
  index.cars.push(entry)
  writeFileSync(indexPath, JSON.stringify(index, null, 1))
  return entry
}

// ── CLI entry point ──

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const arg = (name, fb = '') => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fb }
  const flag = (name) => process.argv.includes(`--${name}`)
  const glbPath = arg('glb')
  const outDir = arg('out')
  const id = arg('id', 'car')
  if (!glbPath || !outDir) {
    console.error('usage: node sf/bake-mesh.mjs --glb <file.glb> --out <lib-dir> --id <id> [--name "..."] [--long 184] [--tall 0.307] [--wide 0.435] [--cabin saloon|suv] [--sheet <png> --mats <png>]')
    process.exit(1)
  }
  const { record, stats } = bakeGlbToCar({
    glbPath: resolve(glbPath),
    id,
    name: arg('name', id),
    long: Number(arg('long', '184')),
    fitTall: Number(arg('tall', '0')),
    fitWide: Number(arg('wide', '0')),
    flipFront: flag('flip-front'),
    sheetPath: arg('sheet') ? resolve(arg('sheet')) : '',
    matsPath: arg('mats') ? resolve(arg('mats')) : '',
    cabin: arg('cabin', 'saloon'),
    colours: arg('colours', 'white,black,red,navy,silver').split(',').filter(Boolean),
    badges: !flag('no-badges'),
    tail: arg('tail') || undefined,
    panoramicRoof: !flag('no-glass-roof'),
  })
  const entry = writeBakedCar(resolve(outDir), id, record)
  console.log(`baked ${id} (${record.name}) in ${stats.ms} ms -> ${join(resolve(outDir), entry.path)} (${(entry.bytes / 1024).toFixed(0)} KB)`)
  console.log(`  size=${stats.size.join('x')} body=${stats.bodySize.join('x')} surface=${stats.surfaceCorners} corners (${(stats.surfaceBytes / 1024).toFixed(0)} KB b64) detail=${(stats.detailBytes / 1024).toFixed(0)} KB cabin=${stats.cabinCells} cells (${stats.cabinClipped} clipped)`)
  console.log(`  metrics: yaw=${stats.metrics.yawDeg.toFixed(2)}° tall=${stats.metrics.finalTallRatio.toFixed(3)} wide=${stats.metrics.finalWideRatio.toFixed(3)} sym=${(stats.metrics.sidesAlike * 100).toFixed(1)}% leaky=${stats.metrics.leaky}`)
  console.log(`  wheels: ${stats.wells.map((w) => `(x=${w.x.toFixed(1)}, y=${w.y.toFixed(1)}, r=${w.r.toFixed(1)})`).join('  ')}`)
  console.log(`  detail counts: ${JSON.stringify(stats.detail)}`)
}
