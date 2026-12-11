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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { coarser, outsideAir, sealLeaks } from '../page/car-sculpt.ts'
import { eyeToWindscreenFoot } from '../page/carplay.ts'
import { decodeSurface, encodeSurface } from '../page/fine.ts'
import { describeCoreFailure, getFineCore, wasmBakeMesh, wasmBakePose, wasmBakeRasterViews } from '../page/fine-core.ts'
import { coarseRolesOf, DEFAULT_PAINT_KIND, encodeCoarseRuns, repaintCoarse } from './coarse-core.mjs'
import { gateHeroCar } from './core-gate.mjs'
import { palette } from '../page/march.ts'
import { exposedFaces, lookOver, wornLooks } from '../page/living.ts'
import { fillTyres } from '../page/wheels.ts'
import { bakeReviewedHero, heroModulesHaveCockpit, heroWheelsOf, resolveHeroModules, reviewedHeroRecipe, selectHeroBody } from './hero-bake.mjs'

const bakeHero = (_opts, input) => bakeReviewedHero(input)
import { packHeroMechanical, validateHeroMesh } from './hero-mesh.mjs'
import { MASK_ID, readSemanticMasks, writeSemanticMasks } from './asset-masks.mjs'
import { brandForCar, loadBadge, stampAtlasBadge } from './badges.mjs'
import { cabinOf, cropToFilled, packWord } from './cabin.mjs'
import { buildMechanicalInterior } from './chassis.mjs'
import { DETAIL_SIZE, detailOf, readPng, writePng } from './detail.mjs'
import { HANDLING } from './fleet.mjs'
import { HERO_VEHICLES } from './hero-vehicles.mjs'
import { footStart, SUSPENSION_SAG, wheelLook } from '../page/wheel-spec.ts'
import { manifestFloorMm, manifestWheelCells, readWheelManifest } from './wheel-manifest.mjs'
import { paintBase, paintColour } from './paints.mjs'
import { clipInteriorToShell, fillPockets, hollowShell, lightOf, paintOf } from './sculpt-cars.mjs'

export const BAKE_CACHE_VERSION = 1

export const RULE_NAMES = [
  'none',
  'mask-override',
  'wheel-zone',
  'end-tyre-rubber',
  'pbr-chrome',
  'pbr-glass',
  'pbr-matte-trim',
  'pbr-gloss-trim',
  'pbr-paint',
  'pbr-shadow-paint',
  'glass-band',
  'pano-roof',
  'rear-lamp',
  'front-lamp-pbr',
  'top-brow-glare',
  'mirror-cap-paint',
  'pbr-near-paint',
  'color-paint',
  'front-lamp-housing',
  'fallback-trim',
  'swallow-inside-glass',
  'swallow-lamp-paint',
  'pillar-seal',
  'rear-tail-promote',
  'chmsl',
  'badge-clear',
  'despeckle',
  'reconcile-views',
  'front-lens-proc',
  'badge-stamp',
  'plate-stamp',
  'mask-badge',
  'mask-plate',
]
const RULE_ID = Object.fromEntries(RULE_NAMES.map((n, i) => [n, i]))

/** Per-voxel last tagger rule names (low 6 bits of `voxelRule`, 0..63; bit 6 = glass-corner-fair, bit 7 = cabin-interior-fair). */
export const VOXEL_RULE_NAMES = [
  'air',
  'initial-paint',
  'behind-mirror-trim',
  'low-weight-paint',
  'trim-guard',
  'detail-mask-glass',
  'lamp-lens',
  'detail-mask-trim',
  'detail-mask-paint',
  'wheel-arch-lining',
  'underbody-lining',
  'skid-plate-trim',
  'wheel-well-recess',
  'wheel-well-cut-border',
  'wheel-well-drum',
  'hollow-shell',
  'glass-backing-clear',
  'glass-leak-seal',
  'cowl-firewall',
  'glass-tint-band',
  'fill-pockets',
  'cabin-shell',
  'cabin-cowl-lining',
  'chassis-fill',
  'mode-a-sheet',
]
export const VOXEL_RULE_ID = Object.fromEntries(VOXEL_RULE_NAMES.map((n, i) => [n, i]))
export const VOXEL_FAIR_GLASS_BIT = 64
export const VOXEL_FAIR_CABIN_BIT = 128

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


/**
 * Drawn wheels by cabin (page/wheels.ts): the Marconi 3's silver turbine wheels, and each hero's, derived from its wheel
 * spec (sf/hero-vehicles.mjs `wheels`, page/wheel-spec.ts `wheelLook`).
 */
export const WHEEL_PRESETS = {
  saloon: { spokes: 10, swept: 0.4, wide: 0.085, rim: [0.76, 0.77, 0.8], caliper: [0.66, 0.07, 0.05], cap: [0.16, 0.16, 0.17], size: 0.72 },
  ...Object.fromEntries(Object.values(HERO_VEHICLES).map((h) => [h.id, wheelLook(h.wheels)])),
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
export function readGlb(bytes, { hero = false } = {}) {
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
  const normals = [], primitives = []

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
        if (hero) {
          const normal = prim.attributes.NORMAL === undefined ? null : readAccessor(prim.attributes.NORMAL, true)
          if (det === 0 || !Number.isFinite(det) || (normal && normal.length !== pos.length)) {
            throw new Error('invalid GLB hero normal transform')
          }
          const inverseDet = 1 / det
          // Columns of the cofactor matrix apply inverse-transpose, including mirrored nodes.
          const transform = [
            m[5] * m[10] - m[6] * m[9], m[6] * m[8] - m[4] * m[10], m[4] * m[9] - m[5] * m[8],
            m[9] * m[2] - m[10] * m[1], m[10] * m[0] - m[8] * m[2], m[8] * m[1] - m[9] * m[0],
            m[1] * m[6] - m[2] * m[5], m[2] * m[4] - m[0] * m[6], m[0] * m[5] - m[1] * m[4],
          ].map((x) => x * inverseDet)
          for (let i = 0; i < pos.length; i += 3) {
            const [x, y, z] = normal ? normal.subarray(i, i + 3) : [0, 0, 0]
            const nx = transform[0] * x + transform[3] * y + transform[6] * z
            const ny = transform[1] * x + transform[4] * y + transform[7] * z
            const nz = transform[2] * x + transform[5] * y + transform[8] * z
            const length = Math.hypot(nx, ny, nz)
            if (normal && (!Number.isFinite(length) || length <= 0)) throw new Error('invalid GLB hero normal')
            normals.push(...(normal ? [nx / length, ny / length, nz / length] : [0, 0, 0]))
          }
          const corners = idx?.length ?? vc
          if (corners % 3 || (uv && uv.length !== vc * 2) || idx?.some((index) => index >= vc)) {
            throw new Error('invalid GLB hero primitive')
          }
          primitives.push({
            firstTriangle: indices.length / 3,
            triangleCount: corners / 3,
            material: prim.material ?? -1,
          })
        }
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
    ...(hero ? {
      hero: {
        normals: Float32Array.from(normals),
        primitives,
        materials: (json.materials ?? []).map((material) => ({
          material,
          normalTex: loadTex(material.normalTexture),
        })),
      },
    } : {}),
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
function swallowInsideGlass(cls, W, H, viewName, maxArea = 9000, locked = null, ruleId = null) {
  const setGlass = (t) => {
    if (locked?.[t]) return
    if (cls[t] !== GLASS) { cls[t] = GLASS; if (ruleId) ruleId[t] = RULE_ID['swallow-inside-glass'] }
  }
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
      for (const t of part.texels) setGlass(t)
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
  for (let i = 0; i < W * H; i++) if (cls[i] !== GLASS && !ext[i]) setGlass(i)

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
          setGlass(j)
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
      for (const t of part.texels) setGlass(t)
    }
  }
}

/**
 * Clears specks from a view's classes: a texel with at most one neighbour of its own class takes the class most of its
 * eight neighbours have (five or more), and a patch of fewer than `small` texels set wholly in one other class (paint,
 * trim or lamp) takes that class. Lone texels of trim scattered over paint drew teeth along a headlamp's brow (#262).
 */
function despeckle(cls, W, H, small = 10, locked = null, ruleId = null) {
  const free = (k) => k === PAINT || k === TRIM || k === LAMP || k === GLASS
  const setD = (t, next) => {
    if (locked?.[t]) return
    if (cls[t] !== next) { cls[t] = next; if (ruleId) ruleId[t] = RULE_ID['despeckle'] }
  }
  // (In place: each change makes more neighbours agree, so it settles; on a copy, pairs of lone texels swapped.)
  const majority = () => { for (let pass = 0, changed = 1; pass < 8 && changed; pass++) {
    changed = 0
    const count = new Uint8Array(256)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const t = y * W + x, own = cls[t]
      if (locked?.[t] || !free(own)) continue
      count.fill(0)
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if (a || b) count[cls[t + b * W + a]]++
      if (count[own] > 1) continue
      let best = own, most = 0
      for (const k of [PAINT, TRIM, LAMP, GLASS]) if (count[k] > most) { most = count[k]; best = k }
      if (most >= 5 && best !== own) { setD(t, best); changed++ }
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
      if (!lamp[t] || locked?.[t]) continue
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
      if (best >= 0) setD(t, best)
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
      if (whole && around >= 0 && free(around) && around !== GLASS && (part.texels.length < small || around === LAMP)) for (const t of part.texels) setD(t, around)
    }
  }
  // (What the lamp's opening and the patches gave over may leave a texel alone again.)
  majority()
  // Smooth single-texel sawtooth steps along PAINT/TRIM borders (lower bumper lips, headlamp/taillamp shoulders)
  // without breaking 2-texel cardinal chrome strips or moldings.
  for (let pass = 0; pass < 4; pass++) {
    const snap = Uint8Array.from(cls)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const t = y * W + x, own = snap[t]
      if (locked?.[t] || (own !== PAINT && own !== TRIM)) continue
      const other = own === PAINT ? TRIM : PAINT
      let sameC = 0, otherC = 0
      for (const nIdx of [t - 1, t + 1, t - W, t + W]) {
        if (snap[nIdx] === own) sameC++
        else if (snap[nIdx] === other) otherC++
      }
      if (sameC <= 1 && otherC >= 3) setD(t, other)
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
  const D = (span) => Math.max(26, Math.min(30, Math.round(span * 1.15)))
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
  const lean = (c, minLean = 0.65) => Math.max(minLean, Math.min(1, Math.abs(c)))
  // The nose: found in the front view (or, failing that, the top view's spot or nose crest).
  let nose = front.badgeSpot
  if (!nose && top.badgeSpot) {
    const z = top.badgeSpot.cy / T, x = top.badgeSpot.cx / T
    let y = h - 1
    while (y > 0 && !kinds[(y * d + Math.floor(z)) * w + Math.min(w - 1, Math.floor(x))]) y--
    nose = { cx: z * T, cy: (y + 0.5) * T, span: top.badgeSpot.span }
  }
  let richterGrille = null
  if (brand === 'richter') {
    const W = front.W, H = front.H
    // Scan twin kidney grille top edge near front center so the hood roundel sits cleanly right above the grilles.
    let bestY = -1, sumX = 0, cntX = 0
    for (let x = Math.floor(W * 0.44); x <= Math.ceil(W * 0.56); x++) {
      for (let y = Math.floor(H * 0.40); y <= Math.floor(H * 0.60); y++) {
        if (front.cls[y * W + x] !== PAINT) continue
        let trimBelow = 0
        for (let dy = 1; dy <= 5; dy++) if (y - dy >= 0 && front.cls[(y - dy) * W + x] === TRIM) trimBelow++
        if (trimBelow >= 3) {
          if (y > bestY) { bestY = y; sumX = x; cntX = 1 }
          else if (y === bestY) { sumX += x; cntX++ }
          break
        }
      }
    }
    if (bestY > 0 && cntX >= 3) richterGrille = { cx: sumX / cntX, top: bestY }
  }
  if (!nose && richterGrille) {
    nose = { cx: richterGrille.cx, cy: richterGrille.top + 4, span: 20 }
  }
  top.badgeSpot = null
  front.badgeSpot = null
  front.extraClearRect = null
  top.extraClearRect = null
  if (nose) {
    const size = richterGrille ? 25 : D(nose.span), n = normalAt('front', nose.cx, nose.cy, 0, 1)
    const frontCy = richterGrille ? Math.max(nose.cy, richterGrille.top + 10) : nose.cy
    front.badgeSpot = { cx: nose.cx, cy: frontCy, sizePx: size, sizePy: Math.round(size * lean(n[0], brand === 'marconi' ? 0.84 : 0.78)) }
    if (richterGrille) {
      // Keep extraClearRect strictly ABOVE the procedural brushed-chrome twin-kidney top rim so it never carves into chrome!
      front.extraClearRect = [
        Math.max(0, Math.floor(richterGrille.cx - 18)),
        Math.min(front.W - 1, Math.ceil(richterGrille.cx + 18)),
        Math.max(0, Math.floor(richterGrille.top + 3)),
        Math.min(front.H - 1, Math.ceil(richterGrille.top + 26)),
      ]
    }
    if (Math.abs(n[1]) > 0.25) {
      // Smoothly interpolate surface X across surrounding cells using the exact `frontCy` so `top` & `front` align 100%!
      const zf = Math.max(0, Math.min(d - 1.001, nose.cx / T - 0.5))
      const yf = Math.max(0, Math.min(h - 1.001, frontCy / T - 0.5))
      const z0 = Math.floor(zf), y0 = Math.floor(yf), az = zf - z0, ay = yf - y0
      const surfX = (zz, yy) => {
        for (let x = w - 1; x >= 0; x--) if (kinds[(yy * d + zz) * w + x]) return x + 0.5
        return w * 0.85
      }
      const xTop =
        (surfX(z0, y0) * (1 - az) + surfX(Math.min(d - 1, z0 + 1), y0) * az) * (1 - ay) +
        (surfX(z0, Math.min(h - 1, y0 + 1)) * (1 - az) + surfX(Math.min(d - 1, z0 + 1), Math.min(h - 1, y0 + 1)) * az) * ay
      top.badgeSpot = { cx: xTop * T, cy: nose.cx, sizePx: Math.round(size * lean(n[1], brand === 'marconi' ? 0.78 : 0.68)), sizePy: size }
      front.badgeSpot.x3d = xTop * T
      front.badgeSpot.nx = n[0]
      front.badgeSpot.ny = n[1]
      if (richterGrille) {
        top.extraClearRect = [
          Math.max(0, Math.floor(xTop * T - 20)),
          Math.min(top.W - 1, Math.ceil(xTop * T + 24)),
          Math.max(0, Math.floor(richterGrille.cx - 18)),
          Math.min(top.H - 1, Math.ceil(richterGrille.cx + 18)),
        ]
      }
    } else {
      const zi = Math.max(0, Math.min(d - 1, Math.floor(nose.cx / T)))
      const yi = Math.max(0, Math.min(h - 1, Math.floor(frontCy / T)))
      let xF = w * 0.92
      for (let x = w - 1; x >= 0; x--) if (kinds[(yi * d + zi) * w + x]) { xF = x + 0.5; break }
      front.badgeSpot.x3d = xF * T
      front.badgeSpot.nx = n[0]
      front.badgeSpot.ny = n[1]
    }
  }
  if (rear.badgeSpot) {
    const size = brand === 'richter' ? 28 : brand === 'marconi' ? 26 : D(rear.badgeSpot.span)
    let cy = rear.badgeSpot.cy
    let n = normalAt('rear', rear.badgeSpot.cx, cy, 0, -1)
    if (brand === 'marconi') {
      // Keep the Marconi emblem centered cleanly over the subtle trunk contour right below the spoiler lip (`0.615*H`).
      const yFlat = Math.round(rear.H * 0.615)
      if (Math.abs(n[0]) < 0.85 || Math.abs(cy - yFlat) > 4) {
        cy = yFlat
        n = normalAt('rear', rear.badgeSpot.cx, cy, 0, -1)
      }
    }
    rear.badgeSpot = { cx: rear.badgeSpot.cx, cy, sizePx: size, sizePy: Math.round(size * lean(n[0], brand === 'marconi' ? 0.92 : 0.88)) }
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
      let cy = brand === 'marconi' ? Math.round(H * 0.615) : Math.max(Math.round(H * 0.50), glassBottom - 22)
      let n = normalAt('rear', W * 0.5, cy, 0, -1)
      const clearTop = Math.min(H - 1, glassBottom - 4)
      for (let y = Math.max(0, cy - 22); y <= Math.min(clearTop, cy + 22); y++) {
        for (let x = Math.max(0, cx - 24); x <= Math.min(W - 1, cx + 24); x++) {
          const t = y * W + x
          if (rear.cls[t] === TRIM || rear.cls[t] === GLASS) rear.cls[t] = PAINT
        }
      }
      const size = brand === 'richter' ? 28 : 26
      rear.badgeSpot = { cx: W * 0.5, cy, sizePx: size, sizePy: Math.round(size * lean(n[0], brand === 'marconi' ? 0.92 : 0.88)) }
    }
  }
  if (rear.badgeSpot) {
    const zf = Math.max(0, Math.min(d - 1.001, rear.badgeSpot.cx / T - 0.5))
    const yf = Math.max(0, Math.min(h - 1.001, rear.badgeSpot.cy / T - 0.5))
    const z0 = Math.floor(zf), y0 = Math.floor(yf), az = zf - z0, ay = yf - y0
    const surfXRear = (zz, yy) => {
      for (let x = 0; x < w; x++) if (kinds[(yy * d + zz) * w + x]) return x + 0.5
      return w * 0.06
    }
    const xRear =
      (surfXRear(z0, y0) * (1 - az) + surfXRear(Math.min(d - 1, z0 + 1), y0) * az) * (1 - ay) +
      (surfXRear(z0, Math.min(h - 1, y0 + 1)) * (1 - az) + surfXRear(Math.min(d - 1, z0 + 1), Math.min(h - 1, y0 + 1)) * az) * ay
    const rn = normalAt('rear', rear.badgeSpot.cx, rear.badgeSpot.cy, 0, -1)
    rear.badgeSpot.x3d = xRear * T
    rear.badgeSpot.nx = rn[0]
    rear.badgeSpot.ny = rn[1]
  }
  // Clear `cls[t] = PAINT` under badge clear rects and circles BEFORE `rebaseBakedCells` so dark `TRIM_KIND`
  // voxels never linger under replacement emblems or draw a black hood-grille notch (#262).
  if (richterGrille && front.extraClearRect) {
    const [x0, x1, y0, y1] = front.extraClearRect
    const yFloor = Math.max(0, Math.floor(richterGrille.top - 1))
    for (let y = Math.max(yFloor, y0); y <= Math.min(front.H - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(front.W - 1, x1); x++) {
        const k = front.cls[y * front.W + x]
        if (k !== GLASS && k !== LAMP && k !== NONE) front.cls[y * front.W + x] = PAINT
      }
    }
  }
  if (top.extraClearRect) {
    const [x0, x1, y0, y1] = top.extraClearRect
    for (let y = Math.max(0, y0); y <= Math.min(top.H - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(top.W - 1, x1); x++) {
        const k = top.cls[y * top.W + x]
        if (k !== GLASS && k !== LAMP && k !== NONE) top.cls[y * top.W + x] = PAINT
      }
    }
  }
  for (const name of ['front', 'rear', 'top']) {
    const view = classified[name], spot = view.badgeSpot
    if (!spot) continue
    const rMax = Math.ceil(Math.max(spot.sizePx, spot.sizePy) * 0.72)
    for (let y = Math.max(0, Math.floor(spot.cy - rMax)); y <= Math.min(view.H - 1, Math.ceil(spot.cy + rMax)); y++) {
      const dy = (y + 0.5 - spot.cy) / Math.max(1, spot.sizePy * 0.72)
      for (let x = Math.max(0, Math.floor(spot.cx - rMax)); x <= Math.min(view.W - 1, Math.ceil(spot.cx + rMax)); x++) {
        const dx = (x + 0.5 - spot.cx) / Math.max(1, spot.sizePx * 0.72)
        if (dx * dx + dy * dy > 1) continue
        if (richterGrille && name === 'front' && y < richterGrille.top - 1) continue
        const t = y * view.W + x
        if (view.cls[t] === TRIM) view.cls[t] = PAINT
      }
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
      if (kept(k) && !classified[name].locked?.[t] && out[t] !== k) {
        out[t] = k
        if (classified[name].ruleId) classified[name].ruleId[t] = RULE_ID['reconcile-views']
      }
    }
    next[name] = out
  }
  for (const name of VIEW_NAMES) classified[name].cls.set(next[name])
}

function buildDetailFromGlbViews({ kinds, size, views, hasMR, panoramicRoof = true, badges = true, brand = null, semanticMasks = null, preparedWells = null }) {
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
  const resolvedMasks = typeof semanticMasks === 'string'
    ? readSemanticMasks(semanticMasks, vData)
    : semanticMasks
  const fullMaskMode = resolvedMasks?.mode === 'full'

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
  const wells = preparedWells ?? detectWheelsFromSide(right.rgba, right.mr, right.W, right.H, hasMR)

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
    if (metal >= 140 || (metal > paintMetal + 70 && rough < 38)) return [TRIM, RULE_ID['pbr-chrome']] // chrome / brightwork
    if (glassBand && rough <= Math.min(26, paintRough - 20) && metal <= Math.min(8, paintMetal - 1) && l > 0.06 && l < 0.85) return [GLASS, RULE_ID['pbr-glass']]
    if (rough >= paintRough + 10) return [TRIM, RULE_ID['pbr-matte-trim']] // matte cladding, rubber, intakes, diffuser, wiper
    if (rough <= paintRough - 8 && l < paintLum * 0.80 && metal <= paintMetal - 2) return [TRIM, RULE_ID['pbr-gloss-trim']] // gloss-black pillars
    const paintLike = Math.abs(rough - paintRough) <= 9 && Math.abs(metal - paintMetal) <= 8
    if (paintLike && dist < 44 && l >= paintLum * 0.45) return [PAINT, RULE_ID['pbr-paint']]
    // Paint in its own shadow (a door handle's recess, a shut line, the underside of a crease): the same PBR and hue,
    // only darker. Its darkness is drawn by the seams; told as trim it drew short black bars on a repaint.
    if (paintLike && l >= paintLum * 0.30 && l < paintLum && hueOfPaint(r, g, b) > 0.985) return [PAINT, RULE_ID['pbr-shadow-paint']]
    return [-1, 0]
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

  const applyRuleDiff = (v, snap, ruleName) => {
    const rid = RULE_ID[ruleName]
    for (let t = 0; t < v.n; t++) {
      if (v.locked[t]) {
        v.cls[t] = v.overrideCls[t]
        v.wheel[t] = v.overrideWheel[t]
        v.ruleId[t] = v.overrideRule[t]
        continue
      }
      if (v.cls[t] !== snap[t]) v.ruleId[t] = rid
    }
  }

  const classified = {}
  for (const name of VIEW_NAMES) {
    const { W, H, rgba, mr, norm } = vData[name]
    const n = W * H
    const cls = new Uint8Array(n).fill(NONE)
    const wheel = new Uint8Array(n)
    const ruleId = new Uint8Array(n)
    const locked = new Uint8Array(n)
    const chromeOverride = new Uint8Array(n)
    const overrideCls = new Uint8Array(n)
    const overrideWheel = new Uint8Array(n)
    const overrideRule = new Uint8Array(n)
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
        const nx = norm[o] / 127.5 - 1
        const nz = norm[o + 2] / 127.5 - 1

        if (fullMaskMode) continue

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
              ruleId[t] = RULE_ID['wheel-zone']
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
            ruleId[t] = RULE_ID['end-tyre-rubber']
            continue
          }
        }

        // Greenhouse glass detection.
        // (A PBR car's roof rails run just above its side glass: its band stops below them; on side views restrict
        // GLASS to side-facing panes `|nz| >= 0.38` so grazing front windshields & rear windows never smear 7-texel
        // black frit onto the painted A-pillar or rear spoiler!)
        const sidePaneFacing = !pbrClusters || Math.abs(nz) >= 0.35
        const inSideGlassBand = (name === 'right' || name === 'left') && sidePaneFacing && y >= H * 0.48 && y <= H * (pbrClusters ? 0.87 : 0.96) && x >= W * (pbrClusters ? 0.14 : 0.12) && x <= W * (pbrClusters ? 0.68 : 0.80)
        const inFrontGlassBand = name === 'front' && y >= H * 0.56 && x >= W * 0.14 && x <= W * 0.86
        const inRearGlassBand = name === 'rear' && y >= H * 0.62 && x >= W * 0.14 && x <= W * 0.86
        const inTopGlassBand = name === 'top' && x >= W * 0.03 && x <= W * 0.78 && y >= H * 0.12 && y <= H * 0.88

        // Automotive glass separates from body paint via two complementary PBR signatures:
        //   1. Over metallic paint (paintMetal >= 30, e.g. bright-red metallic): glass is dielectric (much lower metal).
        //   2. Over low-metal / dark paint (e.g. charcoal SUV): glass is far glossier than paint (much lower roughness)
        //      and non-metallic, even when smoked/tinted down to lum ~0.12.
        const dist = Math.hypot(r - paintRgb[0], g - paintRgb[1], b - paintRgb[2])
        const inGlassBand = inSideGlassBand || inFrontGlassBand || inRearGlassBand || inTopGlassBand
        const [pbr, pbrRule] = pbrClusters ? pbrClass(rough, metal, l, dist, inGlassBand && sat < 0.32, r, g, b) : [-1, 0]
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
          ruleId[t] = pbr === GLASS ? pbrRule : RULE_ID['glass-band']
          continue
        }

        // Panoramic tinted glass roof on top view (dark low-roughness roof center between windscreen & rear glass).
        // Taper the lateral margin smoothly with the fastback roof rails and require clearly darker colour than
        // painted roof rails so it NEVER bites a black notch into the red rear roof rail!
        if (panoramicRoof && name === 'top' && x >= W * 0.18 && x <= W * 0.72) {
          const tRear = Math.max(0, Math.min(1, (W * 0.42 - x) / (W * 0.28)))
          const latMargin = 0.24 + 0.08 * tRear
          const darkerThanPaint = l < paintLum * 0.68 && (paintSat < 0.22 || r < paintRgb[0] * 0.76)
          if (y >= H * latMargin && y <= H * (1 - latMargin) && darkerThanPaint && (!hasMR || rough < 85)) {
            cls[t] = GLASS
            ruleId[t] = RULE_ID['pano-roof']
            continue
          }
        }

        // Lamp zones (check rear tail lamps BEFORE paint so red tail-lamp lenses don't get classified as red paint!).
        // On swept-back chromatic cars (e.g. red Marconi 3), `top` view sees into the front headlamp lens (which must
        // stay desaturated smoked LAMP rather than raw blue-sky TRIM). On low-sat dark SUVs (Richter K3), `front` owns
        // the full swept lens right up to the kidney grille surround (`dx >= 0.211 * W`, including bright metallic brow).
        const inFrontLamp =
          (name === 'front' &&
            y >= H * (pbrClusters ? 0.40 : 0.39) &&
            y <= H * (pbrClusters ? 0.565 : 0.64) &&
            Math.abs(x - W * 0.5) >= W * (pbrClusters ? 0.211 : 0.21) &&
            Math.abs(x - W * 0.5) <= W * (pbrClusters ? 0.415 : 0.47)) ||
          ((name === 'right' || name === 'left') && x >= W * (pbrClusters ? 0.855 : 0.82) && y >= H * (pbrClusters ? 0.41 : 0.38) && y <= H * (pbrClusters ? 0.56 : 0.64)) ||
          (paintSat > 0.25 && name === 'top' && x >= W * 0.80 && Math.abs(y - H * 0.5) >= H * 0.22 && Math.abs(y - H * 0.5) <= H * 0.46)
        const inRearLamp =
          (name === 'rear' && y >= H * 0.44 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.14 && Math.abs(x - W * 0.5) <= W * 0.47 && isRearTail(x, y)) ||
          ((name === 'right' || name === 'left') && x <= W * 0.14 && y >= H * 0.44 && y <= H * 0.64) ||
          (name === 'top' && x <= W * 0.13 && Math.abs(y - H * 0.5) >= H * 0.22 && Math.abs(y - H * 0.5) <= H * 0.46)

        if (inRearLamp && (!isPaintColor(r, g, b) || (hasMR && metal < paintMetal - 22)) && l > 0.14 && (!hasMR || rough < 140)) {
          cls[t] = LAMP
          ruleId[t] = RULE_ID['rear-lamp']
          continue
        }

        // Front headlamp PBR optics check (BEFORE paint so glossy/metallic lenses, bright upper brows, & smoked
        // reflector pockets inside dark-charcoal SUV headlamps never get misclassified as body paint or chrome trim).
        if (inFrontLamp && hasMR && (metal > paintMetal + 15 || rough < paintRough - 10 || (pbrClusters && l > 0.36 && rough < 95)) && sat < 0.28 && l > 0.06) {
          cls[t] = LAMP
          ruleId[t] = RULE_ID['front-lamp-pbr']
          continue
        }

        // Paint check (before front lamp/trim so painted fenders stay paint).
        // Keep overhead specular reflections on the front headlamp brow (top view corners) as PAINT on BOTH
        // low-sat non-PBR cars and PBR SUVs so bright studio reflections on top never draw white teeth on fenders!
        const isTopLampBrowGlare =
          name === 'top' &&
          x >= W * 0.74 &&
          Math.abs(y - H * 0.5) >= H * 0.19 &&
          sat < 0.28 &&
          (pbrClusters ? pbr !== GLASS && (!hasMR || metal < 140) : paintSat <= 0.25)
        if (isTopLampBrowGlare) {
          cls[t] = PAINT
          ruleId[t] = RULE_ID['top-brow-glare']
          continue
        }
        if (pbrClusters) {
          const isGlossBlackPbr = hasMR && rough >= 30 && rough <= 38 && metal <= 6 && l < 0.17
          const isMatteCladPbr = hasMR && rough >= 66 && metal <= 15
          // On side views, grazing front-windshield / rear-glass edges facing forward/backward (`|nz| < 0.38`) belong
          // to `front`/`rear`, not painted side A-pillars/spoilers; keep painted A-pillar/spoiler faces clean PAINT!
          const onSideAPillarGlance =
            (name === 'right' || name === 'left') && y >= H * 0.54 && x >= W * 0.54 && x <= W * 0.72 && Math.abs(nz) < 0.42 && nx > 0.32
          if (onSideAPillarGlance && pbr !== TRIM && !isGlossBlackPbr && !isMatteCladPbr) {
            cls[t] = PAINT
            ruleId[t] = RULE_ID['pbr-paint']
            continue
          }
          if ((name === 'right' || name === 'left') && y >= H * 0.52 && !sidePaneFacing && pbr !== TRIM && !isGlossBlackPbr && !isMatteCladPbr) {
            cls[t] = PAINT
            ruleId[t] = RULE_ID['pbr-paint']
            continue
          }
          // Preserve body-painted outer wing-mirror caps (full cap y = 0.53..0.73*H!) from dark-shadow TRIM bleed,
          // while leaving the gloss-black mirror stalk/underside and PBR gloss-black clusters dark TRIM.
          const inMirrorCap =
            (name === 'front' && Math.abs(x - W * 0.5) >= W * 0.40 && y >= H * 0.54 && y <= H * 0.73) ||
            ((name === 'right' || name === 'left') && x >= W * 0.56 && x <= W * 0.70 && y >= H * 0.54 && y <= H * 0.71) ||
            (name === 'top' && (y < H * 0.16 || y > H * 0.84) && x >= W * 0.54 && x <= W * 0.73)
          const inTopMirrorCap = name === 'top' && (y < H * 0.15 || y > H * 0.85) && x >= W * 0.54 && x <= W * 0.72
          if (
            (inMirrorCap && !isGlossBlackPbr && !isMatteCladPbr && (!hasMR || (rough >= 36 && rough < paintRough + 24 && metal > 4)) && l >= paintLum * 0.38 && hueOfPaint(r, g, b) > 0.88) ||
            (inTopMirrorCap && !isGlossBlackPbr && (!hasMR || rough < 68) && l >= 0.06)
          ) {
            cls[t] = PAINT
            ruleId[t] = RULE_ID['mirror-cap-paint']
            continue
          }
          // By its PBR cluster; between clusters, paint only where it is near paint in both roughness and colour.
          if (pbr === PAINT || pbr === TRIM) { cls[t] = pbr; ruleId[t] = pbrRule; continue }
          if (pbr === -1 && Math.abs(rough - paintRough) <= 14 && dist < 52 && l >= paintLum * 0.45) {
            cls[t] = PAINT
            ruleId[t] = RULE_ID['pbr-near-paint']
            continue
          }
        } else if (isPaintColor(r, g, b) && (!hasMR || rough < 115)) {
          cls[t] = PAINT
          ruleId[t] = RULE_ID['color-paint']
          continue
        }

        // Front headlamp housing: classify the whole smoked/clear non-paint lens uniformly as LAMP (including darker
        // smoked reflector housings on `!pbrClusters` cars so night headlights never extinguish except tiny LEDs!).
        if (inFrontLamp && (!pbrClusters ? sat < 0.35 : (sat < 0.28 && l > 0.06 && (!hasMR || rough < 145)))) {
          cls[t] = LAMP
          ruleId[t] = RULE_ID['front-lamp-housing']
          continue
        }

        // Matte dark trim, pillars, grilles, diffusers, mirror stalks, badges.
        cls[t] = TRIM
        ruleId[t] = RULE_ID['fallback-trim']
      }
    }

    // Apply saved 5-view semantic mask (`override` or `full` mode, #630).
    let maskBadgeSpot = null
    let maskPlateRect = null
    const maskView = resolvedMasks?.views?.[name]
    if (maskView) {
      let mbx0 = W, mbx1 = -1, mby0 = H, mby1 = -1
      let mpx0 = W, mpx1 = -1, mpy0 = H, mpy1 = -1
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const t = y * W + x
          const mId = maskView.mask[t]
          if (!fullMaskMode && mId === MASK_ID.NONE) continue
          if (!fullMaskMode && alpha[t] <= 0) continue
          locked[t] = 1
          let mappedCls = NONE
          let mappedRule = RULE_ID['mask-override']
          let isWheel = 0
          if (mId === MASK_ID.PAINT) mappedCls = PAINT
          else if (mId === MASK_ID.TRIM) mappedCls = TRIM
          else if (mId === MASK_ID.GLASS) mappedCls = GLASS
          else if (mId === MASK_ID.LAMP) mappedCls = LAMP
          else if (mId === MASK_ID.WHEEL) { mappedCls = WHEEL; isWheel = 1 }
          else if (mId === MASK_ID.CHROME) { mappedCls = TRIM; chromeOverride[t] = 1 }
          else if (mId === MASK_ID.RUBBER) mappedCls = RUBBER
          else if (mId === MASK_ID.BADGE) {
            mappedCls = PAINT
            mappedRule = RULE_ID['mask-badge']
            if (x < mbx0) mbx0 = x; if (x > mbx1) mbx1 = x
            if (y < mby0) mby0 = y; if (y > mby1) mby1 = y
          } else if (mId === MASK_ID.PLATE) {
            mappedCls = TRIM
            mappedRule = RULE_ID['mask-plate']
            if (x < mpx0) mpx0 = x; if (x > mpx1) mpx1 = x
            if (y < mpy0) mpy0 = y; if (y > mpy1) mpy1 = y
          } else {
            mappedCls = NONE
            mappedRule = RULE_ID['none']
          }
          cls[t] = mappedCls
          wheel[t] = isWheel
          ruleId[t] = mappedRule
          overrideCls[t] = mappedCls
          overrideWheel[t] = isWheel
          overrideRule[t] = mappedRule
        }
      }
      if (mbx1 >= mbx0) {
        const bw = mbx1 - mbx0 + 1, bh = mby1 - mby0 + 1
        maskBadgeSpot = { cx: (mbx0 + mbx1) * 0.5 + 0.5, cy: (mby0 + mby1) * 0.5 + 0.5, span: Math.max(bw, bh) }
      }
      if (mpx1 >= mpx0) {
        maskPlateRect = { x0: mpx0, x1: mpx1, y0: mpy0, y1: mpy1 }
      }
    }

    if (fullMaskMode) {
      classified[name] = {
        W, H, rgba, mr, n, cls, wheel, lum, alpha,
        ruleId, locked, chromeOverride, overrideCls, overrideWheel, overrideRule,
        badgeSpot: maskBadgeSpot, clearedBadgeRect: null, maskPlateRect, plateRect: null,
      }
      continue
    }

    // Swallow fake painted steering wheels / interior silhouettes enclosed inside glass panes.
    swallowInsideGlass(cls, W, H, name, 9000, locked, ruleId)

    // Swallow enclosed PAINT islands trapped inside front headlamp housings (e.g. dark smoked reflector pockets on
    // charcoal SUVs whose RGB matches charcoal paint) so white/light repaints NEVER splatter paint inside headlights!
    if (name === 'front' || name === 'right' || name === 'left') {
      const inZone = (x, y) =>
        (name === 'front' && y >= H * 0.36 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.20 && Math.abs(x - W * 0.5) <= W * 0.47) ||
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
        if (!locked[t] && cls[t] === PAINT && !vis[t] && inZone(x, y)) { cls[t] = LAMP; ruleId[t] = RULE_ID['swallow-lamp-paint'] }
      }
      // Close 1-2 texel TRIM/PAINT bays & sawteeth along the swept front headlamp bezel so borders stay crisp.
      if (name === 'front') {
        const snap = Uint8Array.from(cls)
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
          if (!inZone(x, y)) continue
          const t = y * W + x
          if (locked[t] || (snap[t] !== PAINT && snap[t] !== TRIM)) continue
          let lc = 0
          for (const ni of [t - 1, t + 1, t - W, t + W]) if (snap[ni] === LAMP) lc++
          if (lc >= 3 || (snap[t - 1] === LAMP && snap[t + 1] === LAMP) || (snap[t - W] === LAMP && snap[t + W] === LAMP)) {
            cls[t] = LAMP
            ruleId[t] = RULE_ID['swallow-lamp-paint']
          }
        }
      }
    }

    // Absorb 3-texel anti-aliased pale window-border fringe into GLASS so the clean black frit band covers it
    // instead of leaving white jagged fringe along the A-pillar and window surrounds.
    for (let pass = 0; pass < 3; pass++) {
      const snap = Uint8Array.from(cls)
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const t = y * W + x
        if (locked[t] || snap[t] !== TRIM) continue
        if (snap[t - 1] !== GLASS && snap[t + 1] !== GLASS && snap[t - W] !== GLASS && snap[t + W] !== GLASS) continue
        const o = t * 4, r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
        const sat = (mx - mn) / Math.max(1, mx)
        // (Not chrome: a PBR car's bright window strip is brightwork, not fringe.)
        if (sat < 0.25 && lum[t] > 0.26 && !(pbrClusters && mr[o + 2] >= 140)) {
          cls[t] = GLASS
          ruleId[t] = RULE_ID['glass-band']
        }
      }
    }
    // Scrub tiny isolated TRIM flecks along the upper edge/corners of rear glass (`suv-close-rear.png`).
    if (name === 'rear') {
      const topSpeckMask = new Uint8Array(n)
      for (let y = Math.floor(H * 0.60); y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const t = y * W + x
        if (!locked[t] && cls[t] === TRIM && lum[t] > 0.24) topSpeckMask[t] = 1
      }
      for (const part of partsOf(topSpeckMask, W, H)) {
        if (part.texels.length > 28) continue
        let touchesGlass = false
        for (const t of part.texels) {
          if (cls[t - 1] === GLASS || cls[t + 1] === GLASS || cls[t - W] === GLASS || cls[t + W] === GLASS) { touchesGlass = true; break }
        }
        if (touchesGlass) for (const t of part.texels) if (!locked[t]) { cls[t] = GLASS; ruleId[t] = RULE_ID['glass-band'] }
      }
    }

    // On rear view, promote dark/red tail-lamp lens pixels enclosed right beside detected tail-lamp reverse bars
    // into LAMP so the entire brake-light lens glows rich crimson red at night (not just the white reverse bar).
    if (name === 'rear' || name === 'right' || name === 'left') {
      for (let pass = 0; pass < 5; pass++) {
        const snap = Uint8Array.from(cls)
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
          const t = y * W + x
          if (locked[t] || (snap[t] !== TRIM && snap[t] !== PAINT)) continue
          const inRearZone =
            (name === 'rear' && y >= H * 0.44 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.14 && Math.abs(x - W * 0.5) <= W * 0.47 && isRearTail(x, y)) ||
            ((name === 'right' || name === 'left') && x <= W * 0.14 && y >= H * 0.44 && y <= H * 0.64)
          if (!inRearZone) continue
          if (snap[t - 1] !== LAMP && snap[t + 1] !== LAMP && snap[t - W] !== LAMP && snap[t + W] !== LAMP) continue
          const o = t * 4, r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
          const isReddish = r > g * 1.40 && r > b * 1.15 && r > 32
          const isLens = snap[t] === TRIM && lum[t] > 0.20
          if (isReddish || isLens) { cls[t] = LAMP; ruleId[t] = RULE_ID['rear-tail-promote'] }
        }
      }
      // Absorb stray inner/bottom TRIM notches cutting into the tail-lamp silhouette on PBR SUVs.
      if (name === 'rear') {
        const snap = Uint8Array.from(cls)
        for (let y = Math.floor(H * 0.44); y < Math.floor(H * 0.64); y++) for (let x = 1; x < W - 1; x++) {
          const t = y * W + x
          if (locked[t] || snap[t] !== TRIM || Math.abs(x - W * 0.5) < W * 0.14) continue
          let lc = 0
          for (const ni of [t - 1, t + 1, t - W, t + W]) if (snap[ni] === LAMP) lc++
          if (lc >= 2) { cls[t] = LAMP; ruleId[t] = RULE_ID['rear-tail-promote'] }
        }
      }
      // Center high-mounted stop lamp (CHMSL) bar aligned to 4-texel LAMPS rows so night braking always lights full red.
      if (name === 'rear') {
        let topGlassY = -1
        const cxMid = W >> 1
        for (let y = H - 1; y >= Math.floor(H * 0.65); y--) {
          if (cls[y * W + cxMid] === GLASS) { topGlassY = y; break }
        }
        if (topGlassY > 12) {
          const halfBar = Math.max(8, Math.round(W * 0.08))
          const yHi = Math.floor((topGlassY - 1) / T) * T + T - 1
          const yLo = Math.max(0, yHi - 7)
          for (let y = yLo; y <= yHi; y++) {
            for (let x = Math.max(0, cxMid - halfBar); x <= Math.min(W - 1, cxMid + halfBar); x++) {
              const t = y * W + x
              if (!locked[t] && (cls[t] === GLASS || (y >= yHi - 3 && cls[t] === TRIM))) {
                cls[t] = LAMP
                ruleId[t] = RULE_ID['chmsl']
              }
            }
          }
        }
      }
    }

    // Locate and erase source OEM badges on front/rear/top paint whenever `--no-badges` is passed OR a fictional
    // `brand` ('marconi' | 'richter') is stamped in their place (#569).
    let badgeSpot = maskBadgeSpot
    if ((!badges || brand) && (name === 'front' || name === 'rear' || name === 'top')) {
      const nonPaint = new Uint8Array(n)
      for (let t = 0; t < n; t++) if (cls[t] === TRIM && !locked[t]) nonPaint[t] = 1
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
        if (totalNbr <= 0 || paintNbr <= totalNbr * 0.36) continue
        const pcx = (part.x0 + part.x1) * 0.5, pcy = (part.y0 + part.y1) * 0.5
        const inCenterBadge =
          (name === 'front' && Math.abs(pcx - W * 0.5) < W * 0.08 && pcy >= H * 0.42 && pcy <= H * 0.68 && bw >= 4 && bh >= 4 && bw <= 32 && bh <= 32) ||
          (name === 'rear' && Math.abs(pcx - W * 0.5) < W * 0.08 && pcy >= H * 0.45 && pcy <= H * 0.72 && bw >= 4 && bh >= 4) ||
          (name === 'top' && Math.abs(pcy - H * 0.5) < H * 0.08 && pcx >= W * 0.75 && bw >= 4 && bh >= 4)
        // Wipe isolated small OEM model/trim badges or bumper smudges (e.g. rear-left badge on saloon) when `--no-badges` or branded.
        if (paintNbr > totalNbr * 0.78 && part.texels.length < 220 && (!badges || (brand && !inCenterBadge && (name === 'front' || (name === 'rear' && part.y0 >= H * 0.16 && Math.abs(pcx - W * 0.5) < W * 0.42))))) {
          for (const t of part.texels) if (!locked[t]) { cls[t] = PAINT; ruleId[t] = RULE_ID['badge-clear'] }
        }
        if (inCenterBadge) {
          for (const t of part.texels) if (!locked[t]) { cls[t] = PAINT; ruleId[t] = RULE_ID['badge-clear'] }
          // Also clear 1-texel halo right around the source emblem so zero dark/silver rim leaks under the new badge.
          for (let y = Math.max(0, part.y0 - 1); y <= Math.min(H - 1, part.y1 + 1); y++) {
            for (let x = Math.max(0, part.x0 - 1); x <= Math.min(W - 1, part.x1 + 1); x++) {
              const t = y * W + x
              if (!locked[t] && cls[t] === TRIM) { cls[t] = PAINT; ruleId[t] = RULE_ID['badge-clear'] }
            }
          }
          if (part.x0 < bx0) bx0 = part.x0
          if (part.y0 < by0) by0 = part.y0
          if (part.x1 > bx1) bx1 = part.x1
          if (part.y1 > by1) by1 = part.y1
        }
      }
      let clearedBadgeRect = null
      if (bx1 >= bx0) {
        // Clear a generous 9-texel shadow/outline halo around the erased source OEM emblem on front/rear/top paint so
        // zero stray smudge or ring survives behind or beside replacement emblems.
        if (name === 'front' || name === 'rear' || (name === 'top' && bx0 >= W * 0.72)) {
          clearedBadgeRect = [Math.max(0, bx0 - 2), Math.min(W - 1, bx1 + 2), Math.max(0, by0 - 2), Math.min(H - 1, by1 + 2)]
          const hx0 = Math.max(name === 'top' ? Math.floor(W * 0.72) : Math.floor(W * 0.38), bx0 - 9)
          const hx1 = Math.min(name === 'top' ? W - 1 : Math.ceil(W * 0.62), bx1 + 9)
          const hy0 = Math.max(Math.floor(H * 0.35), by0 - 9)
          const hy1 = Math.min(Math.ceil(H * 0.76), by1 + 9)
          for (let y = hy0; y <= hy1; y++) for (let x = hx0; x <= hx1; x++) {
            const t = y * W + x
            if (locked[t] || cls[t] !== TRIM) continue
            let adjGlassOrLamp = false
            for (const q of [-1, 1, -W, W]) {
              const nk = cls[t + q]
              if (nk === GLASS || nk === LAMP || nk === NONE) { adjGlassOrLamp = true; break }
            }
            if (!adjGlassOrLamp) { cls[t] = PAINT; ruleId[t] = RULE_ID['badge-clear'] }
          }
        }
        if (badgeImg && !badgeSpot) {
          const bw = bx1 - bx0 + 1, bh = by1 - by0 + 1
          const span = Math.max(bw, bh)
          const cx = name === 'top' ? (bx0 + bx1) * 0.5 + 0.5 : W * 0.5
          const cy = name === 'top' ? H * 0.5 : (by0 + by1) * 0.5 + 0.5
          badgeSpot = { cx, cy, span }
        }
      }
      despeckle(cls, W, H, 10, locked, ruleId)
      classified[name] = {
        W, H, rgba, mr, n, cls, wheel, lum, alpha,
        ruleId, locked, chromeOverride, overrideCls, overrideWheel, overrideRule,
        badgeSpot, clearedBadgeRect, maskPlateRect, plateRect: null,
      }
      continue
    }
    despeckle(cls, W, H, 10, locked, ruleId)
    classified[name] = {
      W, H, rgba, mr, n, cls, wheel, lum, alpha,
      ruleId, locked, chromeOverride, overrideCls, overrideWheel, overrideRule,
      badgeSpot, clearedBadgeRect: null, maskPlateRect, plateRect: null,
    }
  }

  if (!fullMaskMode) reconcileViews(classified, vData, kinds, size)
  const isPbrTrimCluster = (v, t) => {
    if (!hasMR) return false
    const o = t * 4, r0 = v.rgba[o], g0 = v.rgba[o + 1], b0 = v.rgba[o + 2]
    const l0 = (0.299 * r0 + 0.587 * g0 + 0.114 * b0) / 255
    const rough0 = v.mr[o + 1], metal0 = v.mr[o + 2]
    return (rough0 >= 30 && rough0 <= 38 && metal0 <= 6 && l0 < 0.17) || (rough0 >= 66 && metal0 <= 15)
  }
  // Never let cross-view reconciliation overwrite side-view PBR gloss-black/matte trim clusters (`B/C-pillars`,
  // wheel arches, lower trim) into PAINT on `right`/`left`!
  if (!fullMaskMode && pbrClusters) for (const sName of ['right', 'left']) {
    const v = classified[sName]
    for (let t = 0; t < v.n; t++) {
      if (v.cls[t] === PAINT && v.ruleId[t] === RULE_ID['reconcile-views'] && !v.locked[t] && isPbrTrimCluster(v, t)) {
        v.cls[t] = TRIM
      }
    }
  }
  // Reclassify tiny isolated < 120-texel GLASS islands (OEM badges, backup camera lenses, taillight corners)
  // so shiny spots never render as black window-frit blotches (#262).
  if (!fullMaskMode) for (const name of VIEW_NAMES) {
    const v = classified[name], { W, H, cls } = v
    const snap = Uint8Array.from(cls)
    const gMask = new Uint8Array(v.n)
    for (let t = 0; t < v.n; t++) if (cls[t] === GLASS) gMask[t] = 1
    for (const part of partsOf(gMask, W, H)) {
      if (part.texels.length >= 120) continue
      let touchesLamp = false
      for (const t of part.texels) {
        const px = t % W, py = (t - px) / W
        for (const [ok, ni] of [[px > 0, t - 1], [px + 1 < W, t + 1], [py > 0, t - W], [py + 1 < H, t + W]]) {
          if (ok && cls[ni] === LAMP) { touchesLamp = true; break }
        }
        if (touchesLamp) break
      }
      if (touchesLamp) {
        for (const t of part.texels) cls[t] = LAMP
      } else {
        for (const t of part.texels) cls[t] = pbrClusters && isPbrTrimCluster(v, t) ? TRIM : PAINT
      }
    }
    applyRuleDiff(v, snap, 'despeckle')
  }
  // On swept-back panoramic cars (`saloon`), project the top 2 rows of the rear CHMSL bar into `top` view as a
  // thin 3-texel strip along the top edge of the rear glass (#262).
  if (!fullMaskMode && panoramicRoof && classified.rear && classified.top) {
    const r = classified.rear, tp = classified.top, cxMid = r.W >> 1
    const snapTop = Uint8Array.from(tp.cls)
    let chmslHi = -1, chmslLo = -1
    for (let y = r.H - 1; y >= Math.floor(r.H * 0.65); y--) {
      if (r.cls[y * r.W + cxMid] === LAMP) {
        if (chmslHi < 0) chmslHi = y
        chmslLo = y
      } else if (chmslHi >= 0) {
        break
      }
    }
    if (chmslHi > 12 && chmslLo >= 0) {
      const halfBar = Math.max(8, Math.round(r.W * 0.065))
      const ryStart = Math.max(chmslLo, chmslHi - 1)
      for (let ry = ryStart; ry <= chmslHi; ry++) {
        const cy = Math.min(h - 1, Math.floor(ry / T))
        for (let rz = Math.max(0, cxMid - halfBar); rz <= Math.min(r.W - 1, cxMid + halfBar); rz++) {
          if (r.cls[ry * r.W + rz] !== LAMP) continue
          const cz = Math.min(d - 1, Math.floor(rz / T))
          let surfX = -1
          for (let x = 0; x < w; x++) if (kinds[(cy * d + cz) * w + x]) { surfX = x; break }
          if (surfX < 0) continue
          const px = surfX * T + (T >> 1), py = rz
          if (px >= 0 && px < tp.W && py >= 0 && py < tp.H && tp.cls[py * tp.W + px] !== NONE) {
            for (let tx = Math.max(0, px - 1); tx <= Math.min(tp.W - 1, px + 1); tx++) tp.cls[py * tp.W + tx] = LAMP
          }
        }
      }
      applyRuleDiff(tp, snapTop, 'chmsl')
    }
  }
  // Clean saloon rear-left taillight black holes, lower-left bumper shadow scuff, and painted roof-rail A-pillar slit.
  if (!fullMaskMode && !pbrClusters) {
    if (panoramicRoof && classified.top) {
      const tp = classified.top
      const snapTop = Uint8Array.from(tp.cls)
      for (let x = Math.floor(tp.W * 0.16); x <= Math.ceil(tp.W * 0.72); x++) {
        for (let y = 1; y < tp.H - 1; y++) {
          if (y > tp.H * 0.24 && y < tp.H * 0.76) continue
          const t = y * tp.W + x
          if (snapTop[t] !== TRIM) continue
          let adjGlass = false
          for (const ni of [t - 1, t + 1, t - tp.W, t + tp.W]) if (snapTop[ni] === GLASS) { adjGlass = true; break }
          if (!adjGlass) tp.cls[t] = PAINT
        }
      }
      applyRuleDiff(tp, snapTop, 'pillar-seal')
    }
    if (classified.front) {
      // Morphologically close interior TRIM/shadow pockets inside saloon swept-back front headlamps so lenses read as unbroken smoked optics.
      const f = classified.front
      const snapFL = Uint8Array.from(f.cls)
      for (let pass = 0; pass < 3; pass++) {
        const snap = Uint8Array.from(f.cls)
        for (let y = Math.floor(f.H * 0.38); y < Math.floor(f.H * 0.64); y++) for (let x = 1; x < f.W - 1; x++) {
          if (Math.abs(x - f.W * 0.5) < f.W * 0.21 || Math.abs(x - f.W * 0.5) > f.W * 0.47) continue
          const t = y * f.W + x
          if (snap[t] !== TRIM) continue
          let lc = 0
          for (const ni of [t - 1, t + 1, t - f.W, t + f.W]) if (snap[ni] === LAMP) lc++
          if (lc >= 2) f.cls[t] = LAMP
        }
      }
      applyRuleDiff(f, snapFL, 'front-lamp-housing')
    }
    if (classified.rear) {
      const r = classified.rear
      const snapRInit = Uint8Array.from(r.cls)
      for (let pass = 0; pass < 4; pass++) {
        const snapR = Uint8Array.from(r.cls)
        for (let y = Math.floor(r.H * 0.44); y < Math.floor(r.H * 0.66); y++) for (let x = 1; x < r.W - 1; x++) {
          if (Math.abs(x - r.W * 0.5) < r.W * 0.18) continue
          const t = y * r.W + x
          if (snapR[t] !== TRIM && snapR[t] !== PAINT) continue
          let lc = 0
          for (const ni of [t - 1, t + 1, t - r.W, t + r.W]) if (snapR[ni] === LAMP) lc++
          if (lc >= (snapR[t] === TRIM ? 1 : 2) && (snapR[t] === TRIM || r.lum[t] < 0.28)) r.cls[t] = LAMP
        }
      }
      applyRuleDiff(r, snapRInit, 'rear-tail-promote')
      const snapR2 = Uint8Array.from(r.cls)
      const bMask = new Uint8Array(r.n)
      for (let y = Math.floor(r.H * 0.14); y <= Math.ceil(r.H * 0.42); y++) for (let x = 0; x < r.W; x++) {
        if (Math.abs(x - r.W * 0.5) < r.W * 0.14) continue
        const t = y * r.W + x
        if (r.cls[t] === TRIM) bMask[t] = 1
      }
      for (const part of partsOf(bMask, r.W, r.H)) {
        let isRed = false
        for (const t of part.texels) { const o = t * 4; if (r.rgba[o] > r.rgba[o + 1] * 1.4 && r.rgba[o] > 55) { isRed = true; break } }
        if (!isRed && part.texels.length <= 1600 && part.y0 >= r.H * 0.14) {
          for (const t of part.texels) r.cls[t] = PAINT
        }
      }
      applyRuleDiff(r, snapR2, 'despeckle')
    }
  }
  // Scrub white/grey specular teeth along curved headlamp brows (`front` & `top`), lower rear bumper shadow tears,
  // and jagged curved roof-rail/mirror cutouts on PBR cars after cross-view reconciliation (#262).
  if (!fullMaskMode && pbrClusters) {
    // Eliminate black TRIM arcs that `reconcileViews` copied onto the top-view hood corners above the SUV headlamps
    // AND rear-spoiler lip (`x < 0.055*W`, where dark rear glass/bumper shadow bled onto the painted spoiler).
    if (classified.top) {
      const tp = classified.top
      const snapTp = Uint8Array.from(tp.cls)
      for (let y = 0; y < tp.H; y++) {
        if (Math.abs(y - tp.H * 0.5) >= tp.H * 0.18) {
          for (let x = Math.floor(tp.W * 0.76); x < tp.W; x++) {
            const t = y * tp.W + x
            if (tp.cls[t] === TRIM) tp.cls[t] = PAINT
          }
        }
        // Keep painted rear spoiler edge (`x < 0.055*W`) free of dark non-lamp TRIM bleed.
        for (let x = 0; x < Math.floor(tp.W * 0.055); x++) {
          const t = y * tp.W + x
          if (tp.cls[t] === TRIM) tp.cls[t] = PAINT
        }
      }
      applyRuleDiff(tp, snapTp, 'top-brow-glare')
    }
    const f = classified.front
    const snapF = Uint8Array.from(f.cls)
    // Remove any LAMP spillover inside central chrome kidney grilles (`dx < 0.211*W`) or outer wing mirrors after reconcileViews.
    for (let y = 0; y < f.H; y++) for (let x = 0; x < f.W; x++) {
      const t = y * f.W + x
      if (f.cls[t] !== LAMP) continue
      const dxMid = Math.abs(x - f.W * 0.5)
      if (dxMid < f.W * 0.211) {
        f.cls[t] = TRIM
      } else if (dxMid > f.W * 0.415 || y > f.H * 0.565 || y < f.H * 0.40) {
        f.cls[t] = isPbrTrimCluster(f, t) ? TRIM : PAINT
      }
    }
    // Morphologically close + column-fill interior TRIM/PAINT cavities inside each front headlamp so the full-width
    // Ref 6 optics span cleanly from inner kidney-grille tip (`0.211*W`) to outer swept fender corner!
    for (let pass = 0; pass < 4; pass++) {
      const snap = Uint8Array.from(f.cls)
      for (let y = Math.floor(f.H * 0.40); y < Math.floor(f.H * 0.565); y++) for (let x = 1; x < f.W - 1; x++) {
        const dxMid = Math.abs(x - f.W * 0.5)
        if (dxMid < f.W * 0.211 || dxMid > f.W * 0.415) continue
        const t = y * f.W + x
        if (snap[t] !== TRIM && snap[t] !== PAINT) continue
        let lc = 0
        for (const ni of [t - 1, t + 1, t - f.W, t + f.W]) if (snap[ni] === LAMP) lc++
        if (lc >= (snap[t] === TRIM ? 2 : 3)) f.cls[t] = LAMP
      }
    }
    // Vertically fill each headlight column between its lowest and highest LAMP texel (eliminates inner/lower paint bites).
    {
      const fLampMask = new Uint8Array(f.n)
      for (let t = 0; t < f.n; t++) if (f.cls[t] === LAMP) fLampMask[t] = 1
      for (const part of partsOf(fLampMask, f.W, f.H)) {
        if (part.texels.length < 40) continue
        const yMinCol = new Int16Array(f.W).fill(f.H)
        const yMaxCol = new Int16Array(f.W).fill(-1)
        for (const t of part.texels) {
          const px = t % f.W, py = (t - px) / f.W
          if (py < yMinCol[px]) yMinCol[px] = py
          if (py > yMaxCol[px]) yMaxCol[px] = py
        }
        for (let x = part.x0; x <= part.x1; x++) {
          if (yMaxCol[x] < yMinCol[x]) continue
          // Smooth tiny 1-3 texel top-brow notches by bridging from neighbors within +-4 texels.
          let hi = yMaxCol[x], lo = yMinCol[x]
          let lHi = -1, rHi = -1
          for (let dx = 1; dx <= 5 && x - dx >= part.x0; dx++) if (yMaxCol[x - dx] >= hi) { lHi = Math.max(lHi, yMaxCol[x - dx]); break }
          for (let dx = 1; dx <= 5 && x + dx <= part.x1; dx++) if (yMaxCol[x + dx] >= hi) { rHi = Math.max(rHi, yMaxCol[x + dx]); break }
          if (lHi > hi && rHi > hi) hi = Math.min(lHi, rHi)
          // Also trim 1-3 texel isolated upward spikes protruding above the smooth headlight top brow!
          let lLo = f.H, rLo = f.H
          for (let dx = 1; dx <= 4 && x - dx >= part.x0; dx++) lLo = Math.min(lLo, yMaxCol[x - dx])
          for (let dx = 1; dx <= 4 && x + dx <= part.x1; dx++) rLo = Math.min(rLo, yMaxCol[x + dx])
          const browCap = Math.max(lLo, rLo)
          if (browCap < f.H && hi > browCap + 1) {
            for (let y = browCap + 1; y <= hi; y++) {
              const t = y * f.W + x
              if (!f.locked[t] && f.cls[t] === LAMP) f.cls[t] = PAINT
            }
            hi = browCap
          }
          for (let y = lo; y <= hi; y++) {
            const t = y * f.W + x
            if (!f.locked[t] && (f.cls[t] === PAINT || f.cls[t] === TRIM)) f.cls[t] = LAMP
          }
        }
      }
      // Mirror front LAMP mask left-right symmetrically so both headlamps share an identical crisp silhouette.
      const snapSymL = Uint8Array.from(f.cls)
      for (let y = Math.floor(f.H * 0.40); y <= Math.floor(f.H * 0.565); y++) {
        for (let x = 0; x < f.W >> 1; x++) {
          const mx = f.W - 1 - x
          const dxMid = Math.abs(x - f.W * 0.5)
          if (dxMid < f.W * 0.211 || dxMid > f.W * 0.415) continue
          const tL = y * f.W + x, tR = y * f.W + mx
          if (snapSymL[tL] === LAMP && snapSymL[tR] !== NONE && !f.locked[tR]) f.cls[tR] = LAMP
          else if (snapSymL[tR] === LAMP && snapSymL[tL] !== NONE && !f.locked[tL]) f.cls[tL] = LAMP
        }
      }
    }
    // Swallow enclosed PAINT stripes inside both lower front fog intakes (`y = 0.16..0.38*H, dxMid = 0.22..0.44*W`).
    {
      const fogP = new Uint8Array(f.n)
      for (let y = Math.floor(f.H * 0.16); y <= Math.floor(f.H * 0.38); y++) {
        for (let x = 0; x < f.W; x++) {
          const dxMid = Math.abs(x - f.W * 0.5)
          if (dxMid < f.W * 0.22 || dxMid > f.W * 0.44) continue
          const t = y * f.W + x
          if (f.cls[t] === PAINT) fogP[t] = 1
        }
      }
      for (const part of partsOf(fogP, f.W, f.H)) {
        if (part.texels.length > 260) continue
        let trimNbr = 0, totNbr = 0
        for (let y = Math.max(0, part.y0 - 2); y <= Math.min(f.H - 1, part.y1 + 2); y++) {
          for (let x = Math.max(0, part.x0 - 2); x <= Math.min(f.W - 1, part.x1 + 2); x++) {
            const k = f.cls[y * f.W + x]
            if (k !== PAINT) { totNbr++; if (k === TRIM) trimNbr++ }
          }
        }
        if (totNbr > 0 && trimNbr >= totNbr * 0.72) {
          for (const t of part.texels) if (!f.locked[t]) f.cls[t] = TRIM
        }
      }
    }
    for (let y = Math.floor(f.H * 0.46); y < Math.floor(f.H * 0.68); y++) for (let x = 0; x < f.W; x++) {
      if (Math.abs(x - f.W * 0.5) < f.W * 0.19) continue
      const t = y * f.W + x
      if (f.cls[t] === TRIM) {
        const o = t * 4, metal = hasMR ? f.mr[o + 2] : 0
        if (metal < 140 && f.lum[t] > Math.max(0.28, paintLum * 0.85)) f.cls[t] = PAINT
      }
    }
    // Scrub stray isolated dark TRIM wisps/speckles around front headlamp brows & hood corners (including lone tow-hook
    // smudge between headlight and kidney grille), plus baked hood shut-line shadow dashes above grilles/headlights.
    for (let y = Math.floor(f.H * 0.520); y <= Math.floor(f.H * 0.578); y++) for (let x = 0; x < f.W; x++) {
      const dxMid = Math.abs(x - f.W * 0.5)
      if (dxMid > f.W * 0.445) continue
      const t = y * f.W + x
      if (f.cls[t] !== TRIM) continue
      const metal = hasMR ? f.mr[t * 4 + 2] : 0
      if (metal < 140) f.cls[t] = PAINT
    }
    const fBrowMask = new Uint8Array(f.n)
    for (let y = Math.floor(f.H * 0.36); y <= Math.floor(f.H * 0.66); y++) for (let x = 0; x < f.W; x++) {
      const dxMid = Math.abs(x - f.W * 0.5)
      if (dxMid < f.W * 0.175 || dxMid > f.W * 0.465) continue
      const t = y * f.W + x
      if (f.cls[t] === TRIM) fBrowMask[t] = 1
    }
    for (const part of partsOf(fBrowMask, f.W, f.H)) {
      const nearGrille = Math.min(Math.abs(part.x0 - f.W * 0.5), Math.abs(part.x1 - f.W * 0.5)) < f.W * 0.176
      const nearLower = part.y0 <= Math.floor(f.H * 0.37)
      if (!nearGrille && !nearLower && part.texels.length <= 220) {
        for (const t of part.texels) f.cls[t] = PAINT
      }
    }
    // Scrub tiny isolated TRIM flecks on the upper painted windshield-frame roof tips (`y > 0.84*H`, non-chrome specks).
    for (const part of partsOf((() => {
      const m = new Uint8Array(f.n)
      for (let y = Math.floor(f.H * 0.84); y < f.H; y++) for (let x = 0; x < f.W; x++) {
        const t = y * f.W + x
        if (f.cls[t] === TRIM && (!hasMR || f.mr[t * 4 + 2] < 120)) m[t] = 1
      }
      return m
    })(), f.W, f.H)) {
      if (part.texels.length <= 42) for (const t of part.texels) f.cls[t] = PAINT
    }
    applyRuleDiff(f, snapF, 'despeckle')
    for (const sName of ['right', 'left']) {
      const v = classified[sName]
      const snapS = Uint8Array.from(v.cls)
      // Clean front headlamp outer-wing TRIM sketch halo (`x >= 0.82*W, y = 0.40..0.60*H`) so fender corner stays spotless PAINT.
      const sBrowMask = new Uint8Array(v.n)
      for (let y = Math.floor(v.H * 0.40); y <= Math.floor(v.H * 0.62); y++) {
        for (let x = Math.floor(v.W * 0.81); x < v.W; x++) {
          const t = y * v.W + x
          if (v.cls[t] === TRIM && !isPbrTrimCluster(v, t)) sBrowMask[t] = 1
        }
      }
      for (const part of partsOf(sBrowMask, v.W, v.H)) {
        if (part.texels.length <= 240) for (const t of part.texels) v.cls[t] = PAINT
      }
      // Scrub stray small isolated LAMP specks on side views (e.g., stray red dot above side taillight!).
      const sLampMask = new Uint8Array(v.n)
      for (let t = 0; t < v.n; t++) if (v.cls[t] === LAMP) sLampMask[t] = 1
      for (const part of partsOf(sLampMask, v.W, v.H)) {
        if (part.texels.length <= 45) for (const t of part.texels) v.cls[t] = PAINT
      }
      // Bridge small rectangular PAINT notch interrupting the lower satin-silver rocker molding (`y = 0.13..0.24*H`).
      {
        const snapR = Uint8Array.from(v.cls)
        for (let y = Math.floor(v.H * 0.13); y <= Math.floor(v.H * 0.24); y++) {
          for (let x = Math.floor(v.W * 0.30); x <= Math.floor(v.W * 0.70); x++) {
            const t = y * v.W + x
            if (snapR[t] !== PAINT) continue
            let lTrim = false, rTrim = false, dTrim = false
            for (let dx = 1; dx <= 16; dx++) if (x - dx >= 0 && snapR[y * v.W + (x - dx)] === TRIM) { lTrim = true; break }
            for (let dx = 1; dx <= 16; dx++) if (x + dx < v.W && snapR[y * v.W + (x + dx)] === TRIM) { rTrim = true; break }
            for (let dy = 1; dy <= 5; dy++) if (y - dy >= 0 && snapR[(y - dy) * v.W + x] === TRIM) { dTrim = true; break }
            if (lTrim && rTrim && dTrim) v.cls[t] = TRIM
          }
        }
      }
      // Also scrub tiny isolated dark flecks (< 35 texels) on painted side body/fender/mirror caps away from glass/wheels/skirts.
      const sSpeckMask = new Uint8Array(v.n)
      for (let y = Math.floor(v.H * 0.28); y <= Math.floor(v.H * 0.84); y++) {
        for (let x = Math.floor(v.W * 0.12); x < Math.floor(v.W * 0.94); x++) {
          const t = y * v.W + x
          if (v.cls[t] === TRIM && !isPbrTrimCluster(v, t)) sSpeckMask[t] = 1
        }
      }
      for (const part of partsOf(sSpeckMask, v.W, v.H)) {
        if (part.texels.length > 35) continue
        let touchesKeep = false
        for (const t of part.texels) {
          for (const ni of [t - 1, t + 1, t - v.W, t + v.W]) {
            if (ni >= 0 && ni < v.n && (v.cls[ni] === GLASS || v.cls[ni] === WHEEL || v.cls[ni] === NONE)) { touchesKeep = true; break }
          }
          if (touchesKeep) break
        }
        if (!touchesKeep) for (const t of part.texels) v.cls[t] = PAINT
      }
      applyRuleDiff(v, snapS, 'despeckle')
    }
    const r = classified.rear
    const snapRear1 = Uint8Array.from(r.cls)
    const rMask = new Uint8Array(r.n)
    for (let y = Math.floor(r.H * 0.20); y < Math.floor(r.H * 0.68); y++) for (let x = 0; x < r.W; x++) {
      const t = y * r.W + x
      if (r.cls[t] === TRIM) rMask[t] = 1
    }
    for (const part of partsOf(rMask, r.W, r.H)) {
      const bh = part.y1 - part.y0 + 1, pcx = (part.x0 + part.x1) * 0.5
      const touchesValance = part.y0 < r.H * 0.17
      // Real lower-bumper red reflectors live strictly below 0.42*H; tiny stray red dots above the taillights are paint!
      const isReflector = part.y1 < r.H * 0.42 && (() => {
        for (const t of part.texels) {
          const o = t * 4
          if (r.rgba[o] > r.rgba[o + 1] * 1.35 && r.rgba[o] > 55) return true
        }
        return false
      })()
      const nearPlate = part.y0 >= r.H * 0.40 && part.y1 <= r.H * 0.54 && Math.abs(pcx - r.W * 0.5) < r.W * 0.15
      if (!touchesValance && !isReflector && !nearPlate && (bh <= 12 || part.texels.length <= 220)) {
        for (const t of part.texels) r.cls[t] = PAINT
      }
    }
    // Remove thin vertical black needle spurs shooting up the outer rear wheel-arch edges (`y = 0.24..0.42*H, dxMid > 0.38*W`).
    for (let y = Math.floor(r.H * 0.24); y <= Math.floor(r.H * 0.42); y++) {
      for (let x = 1; x < r.W - 1; x++) {
        if (Math.abs(x - r.W * 0.5) < r.W * 0.38) continue
        const t = y * r.W + x
        if (r.cls[t] !== TRIM) continue
        let wRun = 1
        for (let dx = 1; dx <= 5 && x + dx < r.W && r.cls[y * r.W + x + dx] === TRIM; dx++) wRun++
        for (let dx = 1; dx <= 5 && x - dx >= 0 && r.cls[y * r.W + x - dx] === TRIM; dx++) wRun++
        if (wRun <= 5) r.cls[t] = PAINT
      }
    }
    // Keep rear wing-mirror outer 2-texel rim clean PAINT so rear view never bleeds black edge speckles onto mirror caps.
    {
      const snapM = Uint8Array.from(r.cls)
      for (let y = Math.floor(r.H * 0.54); y <= Math.floor(r.H * 0.74); y++) {
        for (let x = 2; x < r.W - 2; x++) {
          if (Math.abs(x - r.W * 0.5) < r.W * 0.39) continue
          const t = y * r.W + x
          if (snapM[t] !== TRIM) continue
          if (snapM[t - 2] === NONE || snapM[t + 2] === NONE || snapM[t + 2 * r.W] === NONE || snapM[t - 2 * r.W] === NONE) {
            r.cls[t] = PAINT
          }
        }
      }
    }
    // Scrub tiny isolated stray LAMP specks (e.g. 2-4 texel red dots above the rear taillights) and tiny roof TRIM dots.
    const rLampMask = new Uint8Array(r.n)
    const rRoofMask = new Uint8Array(r.n)
    for (let y = 0; y < r.H; y++) for (let x = 0; x < r.W; x++) {
      const t = y * r.W + x
      if (r.cls[t] === LAMP) rLampMask[t] = 1
      else if (r.cls[t] === TRIM && y >= Math.floor(r.H * 0.68)) rRoofMask[t] = 1
    }
    for (const part of partsOf(rLampMask, r.W, r.H)) {
      if (part.texels.length <= 45) for (const t of part.texels) r.cls[t] = PAINT
    }
    for (const part of partsOf(rRoofMask, r.W, r.H)) {
      if (part.texels.length > 28) continue
      let touchesGlass = false
      for (const t of part.texels) {
        for (const ni of [t - 1, t + 1, t - r.W, t + r.W]) {
          if (ni >= 0 && ni < r.n && r.cls[ni] === GLASS) { touchesGlass = true; break }
        }
        if (touchesGlass) break
      }
      if (!touchesGlass) for (const t of part.texels) r.cls[t] = PAINT
    }
    applyRuleDiff(r, snapRear1, 'despeckle')
    // Close small inner/lower/upper notches on PBR rear taillights so edges stay smooth, and clear tiny lone rear bumper specks.
    const snapRear2 = Uint8Array.from(r.cls)
    for (let pass = 0; pass < 3; pass++) {
      const snapR = Uint8Array.from(r.cls)
      for (let y = Math.floor(r.H * 0.44); y < Math.floor(r.H * 0.67); y++) for (let x = 1; x < r.W - 1; x++) {
        if (Math.abs(x - r.W * 0.5) < r.W * 0.14) continue
        const t = y * r.W + x
        if (snapR[t] !== TRIM && snapR[t] !== PAINT) continue
        let lc = 0
        for (const ni of [t - 1, t + 1, t - r.W, t + r.W]) if (snapR[ni] === LAMP) lc++
        if (lc >= 2 && (snapR[t] === TRIM || r.rgba[t * 4] > r.rgba[t * 4 + 1] * 1.25)) r.cls[t] = LAMP
      }
    }
    applyRuleDiff(r, snapRear2, 'rear-tail-promote')
    // Enforce clean L/R symmetry on the lower rear bumper diffuser & swallow tiny enclosed PAINT flecks inside the diffuser
    // (fixes stray left diffuser nub & exhaust-tip beige holes!), then smooth the diffuser arch with a 3-pass majority filter.
    const snapDiff = Uint8Array.from(r.cls)
    {
      // Swallow tiny enclosed PAINT islands inside lower diffuser (`y < 0.30*H`).
      const diffP = new Uint8Array(r.n)
      for (let y = 2; y < Math.floor(r.H * 0.30); y++) for (let x = 2; x < r.W - 2; x++) {
        if (r.cls[y * r.W + x] === PAINT) diffP[y * r.W + x] = 1
      }
      for (const part of partsOf(diffP, r.W, r.H)) {
        if (part.texels.length <= 120) {
          for (const t of part.texels) r.cls[t] = TRIM
        }
      }
      // Enforce clean left-right symmetry on the lower rear bumper (`y < 0.38*H`): keep TRIM only where BOTH sides
      // agree (eliminates one-sided stray black nubs on light paint!) except directly inside red reflectors.
      const snapSym = Uint8Array.from(r.cls)
      for (let y = Math.floor(r.H * 0.24); y < Math.floor(r.H * 0.38); y++) {
        for (let x = 0; x < r.W >> 1; x++) {
          const mx = r.W - 1 - x
          const tL = y * r.W + x, tR = y * r.W + mx
          if (snapSym[tL] === TRIM && snapSym[tR] === PAINT) {
            const isRefL = r.rgba[tL * 4] > r.rgba[tL * 4 + 1] * 1.35 && r.rgba[tL * 4] > 55
            if (!isRefL) r.cls[tL] = PAINT
          } else if (snapSym[tR] === TRIM && snapSym[tL] === PAINT) {
            const isRefR = r.rgba[tR * 4] > r.rgba[tR * 4 + 1] * 1.35 && r.rgba[tR * 4] > 55
            if (!isRefR) r.cls[tR] = PAINT
          }
        }
      }
    }
    for (let pass = 0; pass < 5; pass++) {
      const snapD = Uint8Array.from(r.cls)
      for (let y = 2; y < Math.floor(r.H * 0.36); y++) {
        for (let x = 2; x < r.W - 2; x++) {
          const t = y * r.W + x
          const k = snapD[t]
          if (k !== PAINT && k !== TRIM) continue
          const isRef = r.rgba[t * 4] > r.rgba[t * 4 + 1] * 1.35 && r.rgba[t * 4] > 55
          if (isRef) continue
          let pc = 0, tc = 0
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nk = snapD[(y + dy) * r.W + (x + dx)]
            if (nk === PAINT) pc++
            else if (nk === TRIM) tc++
          }
          if (k === PAINT && tc >= 6) r.cls[t] = TRIM
          else if (k === TRIM && pc >= 6) r.cls[t] = PAINT
        }
      }
    }
    applyRuleDiff(r, snapDiff, 'despeckle')
    // Smooth horizontal valance step (`y = 0.15..0.30 * H`) and drop small roof/arch/mirror TRIM specks (preserving true gloss-black & matte PBR clusters & continuous roof rails).
    for (const vName of ['right', 'left']) {
      const v = classified[vName]
      const snapPillar = Uint8Array.from(v.cls)
      // Seal PAINT bleed inside the greenhouse B/C pillars and window surrounds (`x = 0.18..0.60*W`) so light repaints
      // never stain B/C pillars, while NEVER touching the painted front A-pillar (`x > 0.60*W`) or painted wing mirror!
      const gy0 = Math.floor(v.H * 0.48), gy1 = Math.min(v.H - 1, Math.floor(v.H * 0.87))
      const gx0 = Math.floor(v.W * 0.18), gx1 = Math.min(v.W - 1, Math.floor(v.W * 0.60))
      const pBandMask = new Uint8Array(v.n)
      for (let y = gy0; y <= gy1; y++) {
        for (let x = gx0; x <= gx1; x++) {
          if (x >= v.W * 0.55 && y <= v.H * 0.70) continue
          const t = y * v.W + x
          if (v.cls[t] !== PAINT) continue
          pBandMask[t] = 1
          let lHit = false, rHit = false
          for (let dx = 1; dx <= 20; dx++) {
            if (x - dx < 0) break
            const k = v.cls[y * v.W + (x - dx)]
            if (k === NONE) break
            if (k === GLASS || k === TRIM) { lHit = true; break }
          }
          for (let dx = 1; dx <= 20; dx++) {
            if (x + dx >= v.W) break
            const k = v.cls[y * v.W + (x + dx)]
            if (k === NONE) break
            if (k === GLASS || k === TRIM) { rHit = true; break }
          }
          if (lHit && rHit) v.cls[t] = TRIM
        }
      }
      for (const part of partsOf(pBandMask, v.W, v.H)) {
        if (part.x1 >= v.W * 0.55 && part.y0 <= v.H * 0.70) continue
        if (part.y0 > gy0 + 1 && part.y1 < gy1 - 1 && part.texels.length < 1600) {
          for (const t of part.texels) v.cls[t] = TRIM
        }
      }
      applyRuleDiff(v, snapPillar, 'pillar-seal')
      // Scrub tiny stray TRIM flecks floating in painted fender/door panels above wheel arches (never touching PBR clusters).
      const snapSpec = Uint8Array.from(v.cls)
      const tSpecMask = new Uint8Array(v.n)
      for (let y = Math.floor(v.H * 0.18); y < Math.floor(v.H * 0.72); y++) {
        for (let x = 1; x < v.W - 1; x++) {
          const t = y * v.W + x
          if (v.cls[t] === TRIM && !isPbrTrimCluster(v, t)) tSpecMask[t] = 1
        }
      }
      for (const part of partsOf(tSpecMask, v.W, v.H)) {
        if (part.texels.length >= 18) continue
        let paintNbr = 0, totNbr = 0
        for (let y = Math.max(0, part.y0 - 1); y <= Math.min(v.H - 1, part.y1 + 1); y++) {
          for (let x = Math.max(0, part.x0 - 1); x <= Math.min(v.W - 1, part.x1 + 1); x++) {
            const k = v.cls[y * v.W + x]
            if (k !== TRIM) { totNbr++; if (k === PAINT) paintNbr++ }
          }
        }
        if (totNbr > 0 && paintNbr >= totNbr * 0.75) for (const t of part.texels) v.cls[t] = PAINT
      }
      applyRuleDiff(v, snapSpec, 'despeckle')
    }
    for (const vName of ['right', 'left', 'top']) {
      const v = classified[vName]
      const snapRailAll = Uint8Array.from(v.cls)
      const gMask = new Uint8Array(v.n)
      for (let y = 0; y < v.H; y++) for (let x = 0; x < v.W; x++) {
        const t = y * v.W + x
        const inRoofRail = vName === 'top'
          ? (x >= v.W * 0.16 && x <= v.W * 0.72 && ((y >= v.H * 0.16 && y <= v.H * 0.28) || (y >= v.H * 0.72 && y <= v.H * 0.84)))
          : (x >= v.W * 0.16 && x <= v.W * 0.72 && y >= v.H * 0.84)
        const inZone = vName === 'top' ? (y < v.H * 0.24 || y > v.H * 0.76) : (y >= v.H * 0.74)
        if (!inRoofRail && inZone && v.cls[t] === TRIM && !isPbrTrimCluster(v, t)) gMask[t] = 1
      }
      for (const part of partsOf(gMask, v.W, v.H)) {
        const bw = part.x1 - part.x0 + 1
        if (part.texels.length < 55 && bw < 22) for (const t of part.texels) v.cls[t] = PAINT
      }
      // Bridge small <= 4-texel PAINT gaps interrupting continuous PBR SUV roof rails.
      const yRanges = vName === 'top'
        ? [[Math.floor(v.H * 0.18), Math.ceil(v.H * 0.26)], [Math.floor(v.H * 0.74), Math.ceil(v.H * 0.82)]]
        : [[Math.floor(v.H * 0.84), v.H - 1]]
      const snapRail = Uint8Array.from(v.cls)
      for (const [ry0, ry1] of yRanges) {
        for (let y = ry0; y <= ry1; y++) {
          for (let x = Math.floor(v.W * 0.16); x <= Math.ceil(v.W * 0.72); x++) {
            const t = y * v.W + x
            if (snapRail[t] !== PAINT) continue
            let lTrim = false, rTrim = false
            for (let dx = 1; dx <= 8; dx++) if (x - dx >= 0 && snapRail[y * v.W + (x - dx)] === TRIM) { lTrim = true; break }
            for (let dx = 1; dx <= 8; dx++) if (x + dx < v.W && snapRail[y * v.W + (x + dx)] === TRIM) { rTrim = true; break }
            if (lTrim && rTrim) v.cls[t] = TRIM
          }
        }
      }
      applyRuleDiff(v, snapRailAll, 'pillar-seal')
    }
  }
  if (badgeImg) {
    const prevFront = Uint8Array.from(classified.front.cls)
    const prevRear = Uint8Array.from(classified.rear.cls)
    const prevTop = Uint8Array.from(classified.top.cls)
    const savedSpots = { front: classified.front.badgeSpot, rear: classified.rear.badgeSpot, top: classified.top.badgeSpot }
    placeBadges(classified, vData, kinds, size, brand)
    for (const bName of ['front', 'rear', 'top']) {
      if (savedSpots[bName] && !classified[bName].badgeSpot) classified[bName].badgeSpot = savedSpots[bName]
    }
    applyRuleDiff(classified.front, prevFront, 'badge-clear')
    applyRuleDiff(classified.rear, prevRear, 'badge-clear')
    applyRuleDiff(classified.top, prevTop, 'badge-clear')
  }
  // Ensure any fallback-located front/rear badge (such as Richter nose roundel) also clears `clearedBadgeRect` on `front` & `top`.
  for (const name of ['front', 'rear', 'top']) {
    const c = classified[name]
    if (!c.badgeSpot) continue
    const ryScale = brand === 'marconi' ? 1.0 : 0.95
    const x0 = Math.max(0, Math.floor(c.badgeSpot.cx - c.badgeSpot.sizePx * 0.95)), x1 = Math.min(c.W - 1, Math.ceil(c.badgeSpot.cx + c.badgeSpot.sizePx * 0.95))
    const y0 = Math.max(0, Math.floor(c.badgeSpot.cy - c.badgeSpot.sizePy * ryScale)), y1 = Math.min(c.H - 1, Math.ceil(c.badgeSpot.cy + c.badgeSpot.sizePy * ryScale))
    if (!c.clearedBadgeRect) c.clearedBadgeRect = [x0, x1, y0, y1]
    else c.clearedBadgeRect = [Math.min(c.clearedBadgeRect[0], x0), Math.max(c.clearedBadgeRect[1], x1), Math.min(c.clearedBadgeRect[2], y0), Math.max(c.clearedBadgeRect[3], y1)]
  }
  // Keep central front grille trim/chrome strictly free of misprojected side-view or top-view LAMP texels before despeckle.
  if (!fullMaskMode) {
    const f = classified.front
    for (let y = 0; y < f.H; y++) for (let x = 0; x < f.W; x++) {
      const t = y * f.W + x
      if (!f.locked[t] && Math.abs(x - f.W * 0.5) < f.W * (pbrClusters ? 0.211 : 0.22) && f.cls[t] === LAMP) {
        f.cls[t] = TRIM; f.ruleId[t] = RULE_ID['despeckle']
      }
    }
    const topV = classified.top
    for (let y = 0; y < topV.H; y++) for (let x = Math.floor(topV.W * 0.78); x < topV.W; x++) {
      const t = y * topV.W + x
      if (!topV.locked[t] && Math.abs(y - topV.H * 0.5) < topV.H * 0.22 && topV.cls[t] === LAMP) {
        topV.cls[t] = TRIM; topV.ruleId[t] = RULE_ID['despeckle']
      }
    }
    for (const name of VIEW_NAMES) {
      const v = classified[name]
      despeckle(v.cls, v.W, v.H, 10, v.locked, v.ruleId)
    }
  }
  // Smooth border steps along the lower rear bumper valance & upper roof rails on PBR cars without biting thin trims or genuine gloss-black/matte clusters.
  if (!fullMaskMode && pbrClusters) {
    for (const name of VIEW_NAMES) {
      const v = classified[name], { cls, W, H } = v
      const snapAll = Uint8Array.from(cls)
      for (let pass = 0; pass < 4; pass++) {
        const snap = Uint8Array.from(cls)
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
          const t = y * W + x, own = snap[t]
          if (v.locked[t] || (own !== PAINT && own !== TRIM)) continue
          if (own === TRIM && hasMR) {
            const o = t * 4, r0 = v.rgba[o], g0 = v.rgba[o + 1], b0 = v.rgba[o + 2]
            const l0 = (0.299 * r0 + 0.587 * g0 + 0.114 * b0) / 255
            const rough0 = v.mr[o + 1], metal0 = v.mr[o + 2]
            if ((rough0 >= 30 && rough0 <= 38 && metal0 <= 6 && l0 < 0.17) || (rough0 >= 66 && metal0 <= 15)) continue
          }
          const inSmoothZone =
            (name === 'rear' && y >= H * 0.14 && y <= H * 0.36) ||
            ((name === 'right' || name === 'left') && y >= H * 0.68 && y < H * 0.84) ||
            (name === 'top' && ((y < H * 0.16) || (y > H * 0.84)))
          if (!inSmoothZone) continue
          let otherC = 0
          for (const ni of [t - 1, t + 1, t - W, t + W]) if (snap[ni] === (own === PAINT ? TRIM : PAINT)) otherC++
          if (otherC >= 3) cls[t] = own === PAINT ? TRIM : PAINT
        }
      }
      applyRuleDiff(v, snapAll, 'despeckle')
    }
  }

  // Final belt-and-suspenders enforcement of semantic mask overrides (#630).
  for (const name of VIEW_NAMES) {
    const v = classified[name]
    for (let t = 0; t < v.n; t++) {
      if (v.locked[t]) {
        v.cls[t] = v.overrideCls[t]
        v.wheel[t] = v.overrideWheel[t]
        v.ruleId[t] = v.overrideRule[t]
      }
    }
  }

  for (const name of VIEW_NAMES) {
    const { W, H, rgba, mr, n, cls, wheel, lum, alpha, badgeSpot, clearedBadgeRect, chromeOverride, ruleId, maskPlateRect } = classified[name]

    // Thin shut-line seams on PAINT (door cuts, hood cut, trunk cut): exact same thin-seam filter as sf/detail.mjs.
    const isPaint = new Uint8Array(n)
    for (let t = 0; t < n; t++) if (cls[t] === PAINT && !wheel[t]) isPaint[t] = 1
    const shut = spread(spread(lum, isPaint, W, H, 3, true), isPaint, W, H, 3, false)
    const all = new Uint8Array(n).fill(1), within = spread(alpha, all, W, H, 4, false)
    const seam = new Float32Array(n), seamMask = new Uint8Array(n)
    for (let t = 0; t < n; t++) {
      if (isPaint[t] && within[t] > 0.5) {
        const x = t % W, y = (t - x) / W
        if (clearedBadgeRect && x >= clearedBadgeRect[0] && x <= clearedBadgeRect[1] && y >= clearedBadgeRect[2] && y <= clearedBadgeRect[3]) continue
        // Suppress noisy GLB roof-rib shading streaks on top view and dark halo sketch lines hugging front/side lamps & grilles.
        if (pbrClusters && name === 'top' && x >= W * 0.12 && x <= W * 0.74 && y >= H * 0.22 && y <= H * 0.78) continue
        if (pbrClusters && name === 'front' && y >= H * 0.37 && y <= H * 0.59 && Math.abs(x - W * 0.5) <= W * 0.44) continue
        if (pbrClusters && (name === 'right' || name === 'left') && x >= W * 0.83 && y >= H * 0.40 && y <= H * 0.60) continue
        seam[t] = Math.max(0, Math.min(0.50, ((shut[t] - lum[t]) / Math.max(shut[t], 0.08) - 0.12) * 2.8))
        if (!pbrClusters && name === 'rear' && y >= H * 0.56 && y <= H * 0.68) seam[t] *= 0.55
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

    // Front headlamp connected-component Ref 6 DRL synthesis (`pbrClusters` SUV + sleek `!pbrClusters` saloon),
    // rear taillight LED light-pipe signature (`rearLens`), upper-brow mask, and clean outer-border silhouette closing.
    let browMask = null, amberBrowMask = null, lampLocalMin = null, pbrFrontLens = null, pbrFrontAlpha = null, saloonFrontLens = null, rearLens = null
    if (name === 'rear') {
      const rLamp = new Uint8Array(n)
      for (let t = 0; t < n; t++) if (cls[t] === LAMP) rLamp[t] = 1
      rearLens = new Array(n)
      const clamp01 = (q) => Math.max(0, Math.min(1, q))
      const sm = (a, b, q) => { const tt = clamp01((q - a) / (b - a)); return tt * tt * (3 - 2 * tt) }
      const segDist = (px, py, ax, ay, bx, by) => {
        const abx = bx - ax, aby = by - ay
        const tt = clamp01(((px - ax) * abx + (py - ay) * aby) / Math.max(1e-8, abx * abx + aby * aby))
        return Math.hypot(px - (ax + abx * tt), py - (ay + aby * tt))
      }
      for (const part of partsOf(rLamp, W, H)) {
        const bw = part.x1 - part.x0 + 1, bh = part.y1 - part.y0 + 1
        // Skip thin high-mount CHMSL brake strip (stays solid vivid crimson)
        if (bh < 8 || bw < 16 || part.y0 >= H * 0.65) continue
        const isLeft = (part.x0 + part.x1) * 0.5 < W * 0.5
        for (const t of part.texels) {
          const px = t % W, py = (t - px) / W
          let sr = 0, sg = 0, sb = 0
          for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
            // u = 0 inner tailgate side .. 1 outer fender side, v = 0 bottom .. 1 top
            const u = isLeft ? (part.x1 - (px + ox)) / Math.max(1, bw - 1) : ((px + ox) - part.x0) / Math.max(1, bw - 1)
            const v = ((py + oy) - part.y0) / Math.max(1, bh - 1)
            let pipe = 0, core = 0, groove = 0
            if (pbrClusters) {
              // 3D smoked outer gasket bevel + deep recessed dark-ruby housing + razor-crisp sculpted BMW L-blade LED light guides.
              const gasket = 1 - sm(0.018, 0.085, u) * sm(0.018, 0.085, 1 - u) * sm(0.035, 0.125, v) * sm(0.035, 0.125, 1 - v)
              const dBase = segDist(u, v, 0.07, 0.27, 0.73, 0.25)
              const dSweep = segDist(u, v, 0.73, 0.25, 0.91, 0.45)
              const dHook = segDist(u, v, 0.91, 0.45, 0.84, 0.75)
              const dL = Math.min(dBase, dSweep, dHook)
              const dUpper = segDist(u, v, 0.14, 0.74, 0.77, 0.79)
              const pLower = (1 - sm(0.030, 0.088, dL)) * (1 - gasket * 0.88)
              const pUpper = (1 - sm(0.024, 0.068, dUpper)) * 0.90 * (1 - gasket * 0.88)
              pipe = Math.max(pLower, pUpper)
              core = Math.max(1 - sm(0.014, 0.042, dL), (1 - sm(0.012, 0.034, dUpper)) * 0.82) * (1 - gasket * 0.92)
              // Recessed dark smoked inner horizontal channel & perimeter shadow give unmistakable 3D housing depth in daylight!
              groove = Math.max(
                gasket * 0.98,
                (1 - sm(0.035, 0.17, Math.abs(v - 0.51))) * sm(0.08, 0.20, u) * (1 - sm(0.66, 0.78, u))
              )
            } else {
              // Marconi 3 sleek outer C-loop LED light-pipe + crisp horizontal inner blade.
              const dOuter = Math.hypot((u - 0.76) / 0.22, (v - 0.50) / 0.38)
              const pC = (1 - sm(0.14, 0.30, Math.abs(dOuter - 0.78))) * sm(0.45, 0.65, u)
              const pBar = (1 - sm(0.05, 0.13, Math.abs(v - 0.50))) * (1 - sm(0.75, 0.92, u)) * sm(0.06, 0.16, u)
              pipe = Math.max(pC, pBar)
              core = pipe * pipe
            }
            // Keep deep-ruby housing R >= 166 & R > G * 3 (test/bake-mesh.mjs crimson invariant) with crisp sculpted 3D L-blade contrast!
            const rr = 166 + 64 * pipe + 25 * core
            const rg = Math.max(5, 14 - 9 * groove + 34 * pipe + 32 * core)
            const rb = Math.max(6, 15 - 9 * groove + 26 * pipe + 26 * core)
            sr += Math.min(255, rr); sg += Math.min(78, rg); sb += Math.min(68, rb)
          }
          rearLens[t] = [Math.round(sr * 0.25), Math.round(sg * 0.25), Math.round(sb * 0.25)]
        }
      }
    }
    if (name !== 'rear') {
      const fLamp = new Uint8Array(n)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const t = y * W + x
        if (cls[t] === LAMP && (name === 'front' || x >= W * 0.5)) fLamp[t] = 1
      }
      const fDepth = depthIn(fLamp, W, H)
      browMask = new Uint8Array(n)
      amberBrowMask = pbrClusters && (name === 'front' || name === 'right' || name === 'left') ? new Uint8Array(n) : null
      pbrFrontLens = pbrClusters && name === 'front' ? new Array(n) : null
      pbrFrontAlpha = pbrClusters && name === 'front' ? new Float32Array(n) : null
      saloonFrontLens = !pbrClusters && name === 'front' ? new Array(n) : null
      lampLocalMin = new Float32Array(n).fill(1)
      const clamp01 = (q) => Math.max(0, Math.min(1, q))
      const sm = (a, b, q) => { const tt = clamp01((q - a) / (b - a)); return tt * tt * (3 - 2 * tt) }
      const segDist = (px, py, ax, ay, bx, by) => {
        const abx = bx - ax, aby = by - ay
        const tt = clamp01(((px - ax) * abx + (py - ay) * aby) / Math.max(1e-8, abx * abx + aby * aby))
        return Math.hypot(px - (ax + abx * tt), py - (ay + aby * tt))
      }
      for (const part of partsOf(fLamp, W, H)) {
        const bh = part.y1 - part.y0 + 1
        const bwSpan = Math.max(1, part.x1 - part.x0)
        const browRows = pbrClusters ? Math.min(11, Math.max(5, Math.round(bh * 0.42))) : Math.min(7, Math.max(2, Math.round(bh * 0.28)))
        const isLeftLamp = (part.x0 + part.x1) * 0.5 < W * 0.5
        if (pbrFrontLens && bh >= 10 && bwSpan >= 16 && !isLeftLamp) {
          // Record exact dual circular optical projector geometry in unused atlas metadata row y = 1038 (x = 1040..1042, A=255)
          // so pieces.ts ignites BOTH circular projector lenses at night with pixel-exact alignment to the chrome shrouds!
          const p1x = part.x0 + 0.37 * bwSpan, p1y = part.y0 + 0.44 * (bh - 1)
          const p2x = part.x0 + 0.73 * bwSpan, p2y = part.y0 + 0.46 * (bh - 1)
          const rx = Math.max(2, 0.082 * bwSpan), ry = Math.max(2, 0.165 * (bh - 1))
          const o0 = (1038 * DETAIL_SIZE[0] + 1040) * 4
          atlas[o0] = 1
          atlas[o0 + 1] = Math.min(255, Math.round(W * 0.5))
          atlas[o0 + 2] = Math.min(255, Math.round(rx * 4))
          atlas[o0 + 3] = 255
          const o1 = (1038 * DETAIL_SIZE[0] + 1041) * 4
          atlas[o1] = Math.min(255, Math.round(ry * 4))
          atlas[o1 + 1] = Math.min(255, Math.round(Math.abs(p1x - W * 0.5)))
          atlas[o1 + 2] = Math.min(255, Math.round(p1y))
          atlas[o1 + 3] = 255
          const o2 = (1038 * DETAIL_SIZE[0] + 1042) * 4
          atlas[o2] = Math.min(255, Math.round(Math.abs(p2x - W * 0.5)))
          atlas[o2 + 1] = Math.min(255, Math.round(p2y))
          atlas[o2 + 2] = 0
          atlas[o2 + 3] = 255
        }
        for (const t of part.texels) {
          const px = t % W, py = (t - px) / W
          let nearTop = part.y1 - py < browRows && fDepth[t] <= browRows
          if (!nearTop) {
            for (let dy = 1; dy <= browRows; dy++) {
              if (py + dy < H && (isPaint[(py + dy) * W + px] || cls[(py + dy) * W + px] === TRIM)) { nearTop = true; break }
            }
          }
          if (nearTop || fDepth[t] <= (pbrClusters ? 2 : 1) || (py >= (part.y0 + part.y1) * 0.52 && fDepth[t] <= 2)) browMask[t] = 1

          // 2x2 supersampled Ref 6 smoked BMW headlight: full-width continuous golden-amber upper brow slanting down
          // toward the kidney grille, wide flat-bottomed twin white hexagonal U LED cradles + inner grille extension bar,
          // and crisp brushed-chrome circular optical projector shrouds + convex blue-tinted glass domes.
          if (pbrFrontLens && bh >= 10 && bwSpan >= 16) {
            let sr = 0, sg = 0, sb = 0, sa = 0
            const invH = 1 / Math.max(1, bh - 1)
            for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
              // u = 0 INNER kidney-grille tip .. 1 OUTER fender tip, v = 0 bottom .. 1 top
              const u = isLeftLamp ? (part.x1 - (px + ox)) / bwSpan : ((px + ox) - part.x0) / bwSpan
              const v = ((py + oy) - part.y0) * invH
              // Smoothly clip stray dark outer-top voxel notches sticking above the slanted amber brow!
              const browCurve = 0.72 + 0.11 * u
              const browW = Math.max(0.070, 1.92 * invH)
              const topClip = 1 - sm(browCurve + browW * 1.15, browCurve + browW * 1.65, v)
              const sideClip = sm(0.0, 0.04, u) * sm(0.0, 0.05, 1 - u) * sm(0.0, 0.06, v)
              const housingAlpha = topClip * sideClip
              const edgeMask = sm(0.02, 0.08, u) * sm(0.02, 0.08, 1 - u) * sm(0.04, 0.14, v) * topClip

              // 1. Full-width uninterrupted golden-amber top brow bar with Ref-6 vertical micro-louvers slanting toward the grille!
              const dBrow = Math.abs(v - browCurve)
              const amberSpan = sm(0.015, 0.065, u) * sm(0.02, 0.08, 1 - u)
              const amberLouver = 0.78 + 0.22 * Math.sin(u * 138.0)
              const amberCore = (1 - sm(browW * 0.28, browW * 0.82, dBrow)) * amberSpan
              const amberGlow = (1 - sm(browW * 0.54, browW * 1.38, dBrow)) * amberSpan

              // 2. Crisp sculpted twin flat-bottomed hexagonal white LED U-cradles + Ref-6 inner horizontal grille wing!
              const asp = bwSpan / Math.max(1, bh - 1)
              const sd = (ax, ay, bx, by) => segDist(u * asp, v, ax * asp, ay, bx * asp, by)
              const dInWing = sd(0.03, 0.44, 0.15, 0.44)
              const dInDrop = sd(0.15, 0.44, 0.21, 0.18)
              const dInBot  = sd(0.21, 0.18, 0.46, 0.18)
              const dInUp   = sd(0.46, 0.18, 0.51, 0.55)
              const dOutIn  = sd(0.55, 0.55, 0.60, 0.19)
              const dOutBot = sd(0.60, 0.19, 0.85, 0.20)
              const dOutUp  = sd(0.85, 0.20, 0.92, 0.58)
              const dDrl = Math.min(dInWing, dInDrop, dInBot, dInUp, dOutIn, dOutBot, dOutUp)
              const drlHalfW = Math.max(0.056, 1.42 * invH)
              const drlCore = (1 - sm(drlHalfW * 0.30, drlHalfW * 0.86, dDrl)) * edgeMask
              const drlHalo = (1 - sm(drlHalfW * 0.68, drlHalfW * 1.45, dDrl)) * edgeMask

              // 3. Dual unmistakable sculpted brushed-chrome circular optical projector shrouds + convex blue-tinted glass domes!
              const dP1 = Math.hypot((u - 0.34) / 0.112, (v - 0.44) / 0.215)
              const dP2 = Math.hypot((u - 0.73) / 0.112, (v - 0.46) / 0.215)
              const dP = Math.min(dP1, dP2)
              const projOuterBevel = (1 - sm(0.76, 1.14, dP)) * sm(0.54, 0.78, dP) * edgeMask
              const projInnerRing = (1 - sm(0.50, 0.64, dP)) * sm(0.36, 0.52, dP) * edgeMask
              const projLens = (1 - sm(0.46, 0.62, dP)) * edgeMask
              const projCore = (1 - sm(0.0, 0.40, dP)) * edgeMask
              const projGlint = (1 - sm(0.0, 0.24, Math.abs(v - 0.50) * 5.2)) * (1 - sm(0.18, 0.56, dP)) * edgeMask

              // Smoked dark polycarbonate reflector housing with subtle internal baffle depth
              let cr = 11 + 11 * edgeMask * (0.35 + 0.65 * v)
              let cg = 14 + 13 * edgeMask * (0.35 + 0.65 * v)
              let cb = 19 + 17 * edgeMask * (0.35 + 0.65 * v)
              // Gleaming brushed-silver circular projector shrouds (clearly readable inside smoked housing!)
              const shroudShade = 0.74 + 0.26 * clamp01((v - 0.24) / 0.46)
              cr += (166 * projOuterBevel + 104 * projInnerRing) * shroudShade
              cg += (174 * projOuterBevel + 112 * projInnerRing) * shroudShade
              cb += (188 * projOuterBevel + 124 * projInnerRing) * shroudShade
              // Convex deep sapphire-obsidian optical projector dome + crisp specular lens arc + inner core
              cr = cr * (1 - projLens * 0.76) + 24 * projCore + 204 * projGlint
              cg = cg * (1 - projLens * 0.76) + 38 * projCore + 216 * projGlint
              cb = cb * (1 - projLens * 0.76) + 64 * projCore + 240 * projGlint
              // Bold pure-white luminous LED DRL pipes with soft anti-aliased edge
              cr = cr + (168 - cr) * (drlHalo * 0.52)
              cg = cg + (182 - cg) * (drlHalo * 0.52)
              cb = cb + (200 - cb) * (drlHalo * 0.52)
              cr = cr + (253 - cr) * drlCore
              cg = cg + (254 - cg) * drlCore
              cb = cb + (255 - cb) * drlCore
              // Continuous warm golden-amber Ref-6 top brow with vertical micro-louvers
              const aR = (244 + 11 * amberCore) * amberLouver
              const aG = (146 + 58 * amberCore) * amberLouver
              const aB = (22 + 56 * amberCore) * amberLouver
              cr = cr + (aR - cr) * amberGlow
              cg = cg + (aG - cg) * amberGlow
              cb = cb + (aB - cb) * amberGlow
              sr += cr; sg += cg; sb += cb; sa += housingAlpha
            }
            pbrFrontLens[t] = [Math.min(255, Math.round(sr * 0.25)), Math.min(255, Math.round(sg * 0.25)), Math.min(255, Math.round(sb * 0.25))]
            pbrFrontAlpha[t] = sa * 0.25
          } else if (pbrClusters && (name === 'right' || name === 'left') && bh >= 8 && bwSpan >= 10 && part.x1 >= W * 0.84 && amberBrowMask) {
            // Matching wrap-around golden-amber upper headlamp brow on side views so 3/4 angles stay unbroken!
            const vSide = (py - part.y0) / Math.max(1, bh - 1)
            const uSide = (px - part.x0) / Math.max(1, bwSpan)
            if (vSide >= 0.64 && vSide <= 0.88 && uSide >= 0.08 && uSide <= 0.94) {
              amberBrowMask[t] = 1
            }
          } else if (saloonFrontLens && bh >= 8 && bwSpan >= 14) {
            // 2x2 supersampled Marconi 3 sleek smoked LED housing + signature cool-white DRL ribbon + dual projector blocks.
            let sr = 0, sg = 0, sb = 0
            for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
              const u = isLeftLamp ? (part.x1 - (px + ox)) / bwSpan : ((px + ox) - part.x0) / bwSpan
              const v = ((py + oy) - part.y0) / Math.max(1, bh - 1)
              const edgeMask = sm(0.03, 0.10, u) * sm(0.03, 0.10, 1 - u) * sm(0.06, 0.16, v) * sm(0.04, 0.14, 1 - v)
              // Swept upper brow DRL blade + lower inner hockey-stick DRL
              const upCurve = 0.72 + 0.10 * u
              const loCurve = 0.24 + 0.16 * sm(0.25, 0.85, u)
              const ribW = Math.max(0.045, 1.4 / Math.max(1, bh - 1))
              const upBar = (1 - sm(ribW * 0.45, ribW * 1.25, Math.abs(v - upCurve))) * sm(0.08, 0.18, u) * sm(0.05, 0.16, 1 - u)
              const loBar = (1 - sm(ribW * 0.45, ribW * 1.25, Math.abs(v - loCurve))) * sm(0.08, 0.18, u) * (1 - sm(0.68, 0.84, u))
              const dP1 = Math.hypot((u - 0.36) / 0.11, (v - 0.48) / 0.16)
              const dP2 = Math.hypot((u - 0.64) / 0.11, (v - 0.54) / 0.16)
              const proj = Math.max(1 - sm(0.32, 0.75, dP1), 1 - sm(0.32, 0.75, dP2)) * edgeMask
              const drl = Math.max(upBar, loBar * 0.92, proj * 0.65)
              sr += 16 + (244 - 16) * drl
              sg += 20 + (249 - 20) * drl
              sb += 26 + (255 - 26) * drl
            }
            saloonFrontLens[t] = [Math.min(255, Math.round(sr * 0.25)), Math.min(255, Math.round(sg * 0.25)), Math.min(255, Math.round(sb * 0.25))]
          }
        }
      }
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const t = y * W + x
        if (!fLamp[t]) continue
        let mnL = lum[t]
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
          const px = x + dx, py = y + dy
          if (px < 0 || py < 0 || px >= W || py >= H) continue
          const j = py * W + px
          if (fLamp[j] && lum[j] < mnL) mnL = lum[j]
        }
        lampLocalMin[t] = mnL
      }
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
          // surrounds, lamp rims) while preserving genuine satin-silver brightwork (roof rails, Hofmeister-kink
          // window trim, rear center diffuser skid plate, and twin chrome exhaust tips!).
          if (cls[t] === TRIM) {
            const forcedChrome = chromeOverride?.[t] === 1
            const chrome = forcedChrome || (hasMR && mr[so + 2] >= 140)
            const isFrontLampBrow = !forcedChrome && pbrClusters && name === 'front' && y >= H * 0.40 && y <= H * 0.64 && Math.abs(x - W * 0.5) >= W * 0.21
            const isSideLampBrow = !forcedChrome && pbrClusters && (name === 'right' || name === 'left') && x >= W * 0.82 && y >= H * 0.40 && y <= H * 0.62
            const browL = (0.299 * r + 0.587 * g + 0.114 * b) / 255
            const browMx = Math.max(r, g, b), browMn = Math.min(r, g, b)
            const browSat = (browMx - browMn) / Math.max(1, browMx)
            const isSatinBrightwork = !forcedChrome && pbrClusters && browSat < 0.18 && (chrome || browL > 0.44)
            const isFrontLowerIntakeTrim = !forcedChrome && pbrClusters && name === 'front' && y < H * 0.36 && Math.abs(x - W * 0.5) >= W * 0.22 && browL > 0.36 && browSat < 0.22
            const isRearReflector = !forcedChrome && pbrClusters && name === 'rear' && y >= H * 0.18 && y <= H * 0.42 && r > g * 1.35 && r > 55
            const isRearMirrorGlass = !forcedChrome && pbrClusters && name === 'rear' && y >= H * 0.54 && y <= H * 0.74 && Math.abs(x - W * 0.5) >= W * 0.37 && browL > 0.20 && browSat < 0.16
            const isFrontLampBrowTrim = !forcedChrome && pbrClusters && name === 'front' && y >= H * 0.46 && Math.abs(x - W * 0.5) >= W * 0.19 && !chrome
            const inShadowlineZone = !forcedChrome && pbrClusters && !isSatinBrightwork && !isRearMirrorGlass && (
              ((name === 'right' || name === 'left') && y >= H * 0.44) ||
              (name === 'rear' && (y >= H * 0.50 || y < H * 0.42)) ||
              (name === 'top' && (y < H * 0.30 || y > H * 0.70))
            )
            if ((isFrontLampBrow || isSideLampBrow) && browL > 0.28 && browSat < 0.24) {
              if (y >= H * 0.46) {
                a = 0
              } else {
                const sm = Math.min(32, Math.round(browL * 50))
                r = sm; g = sm; b = sm + 2
              }
            } else if (isFrontLowerIntakeTrim) {
              r = 24; g = 26; b = 30
            } else if (isRearReflector) {
              r = 216; g = 26; b = 22
            } else if (isRearMirrorGlass) {
              r = 96; g = 104; b = 112
            } else if (isFrontLampBrowTrim) {
              const sm = Math.min(32, Math.round((0.299 * r + 0.587 * g + 0.114 * b) * 0.22))
              r = sm; g = sm; b = sm + 2
            } else if (isSatinBrightwork && (name === 'right' || name === 'left' || name === 'top' || (name === 'rear' && y < H * 0.32))) {
              // Crisp satin-aluminum finish for roof rails, Hofmeister-kink window trim, rocker strip, rear skid plate & exhaust bezels.
              const satVal = Math.min(168, Math.max(124, Math.round(122 + (browL - 0.35) * 78)))
              r = satVal; g = satVal + 2; b = Math.min(176, satVal + 6)
            } else if (inShadowlineZone) {
              r = 24; g = 26; b = 30
            } else {
              if (!chrome && halo[t]) [r, g, b] = halo[t]
              const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
              const sat = (mx - mn) / Math.max(1, mx)
              const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255
              if ((name === 'front' || name === 'rear' || name === 'top') && chrome && l > 0.48) {
                // Compress bright studio chrome into muted satin chrome so grilles stay crisp without night sparkles.
                const s = 0.46 + (l - 0.48) * 0.18
                const satChr = Math.min(144, Math.round(s * 255))
                r = satChr; g = satChr; b = Math.min(146, satChr + 2)
              } else if (name === 'top' && sat < 0.25 && l > 0.62) {
                const satChr = Math.round(Math.min(142, 118 + (l - 0.62) * 60))
                r = satChr; g = satChr; b = Math.min(148, satChr + 4)
              } else if (sat > 0.14) {
                let isPaintBounce = false
                if (paintSat > 0.25) {
                  const pNorm = Math.hypot(paintRgb[0], paintRgb[1], paintRgb[2]) || 1
                  const cNorm = Math.hypot(r, g, b) || 1
                  isPaintBounce = (r * paintRgb[0] + g * paintRgb[1] + b * paintRgb[2]) / (pNorm * cNorm) > 0.72
                }
                if (isPaintBounce) {
                  const neut = Math.round(Math.min(185, Math.max(18, l * 215)))
                  r = neut; g = neut; b = Math.min(192, neut + 3)
                } else if (sat > 0.18 && l > 0.28) {
                  const neut = Math.round(Math.min(185, Math.max(45, l * 220)))
                  r = neut; g = neut; b = Math.min(194, neut + 4)
                }
              }
            }
          } else if (cls[t] === LAMP) {
            const isRear = name === 'rear' || ((name === 'right' || name === 'left' || name === 'top') && x < W * 0.5)
            if (isRear) {
              if (rearLens && rearLens[t]) {
                [r, g, b] = rearLens[t]
                a = Math.max(a, 0.98)
              } else {
                const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255
                const boost = Math.max(0.70, Math.min(1.0, 0.58 + l * 0.72)) * (fringe[t] ? 0.78 : 1.0)
                r = Math.round(245 * boost); g = Math.round(26 * boost); b = Math.round(16 * boost)
              }
              if (fringe[t]) a *= 0.62
            } else {
              const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
              const sat = (mx - mn) / Math.max(1, mx)
              if (sat > 0.08) {
                const neut = Math.round(0.32 * r + 0.50 * g + 0.18 * b)
                r = neut; g = neut; b = Math.min(255, neut + 5)
              }
              const l2 = (0.299 * r + 0.587 * g + 0.114 * b) / 255
              const isUpperBrow = browMask && browMask[t] === 1
              const isAmberBrow = amberBrowMask && amberBrowMask[t] === 1
              const localMin = lampLocalMin ? lampLocalMin[t] : 0
              const isDiffuseGlare = l2 > 0.24 && localMin >= 0.20
              if (name === 'top') {
                const topLum = pbrClusters
                  ? Math.min(fringe[t] ? 22 : 26, Math.round(10 + l2 * 16))
                  : Math.min(128, Math.round(48 + l2 * 80))
                r = topLum; g = topLum + 2; b = Math.min(136, topLum + 5)
                a *= pbrClusters ? (fringe[t] ? 0.30 : 0.45) : (fringe[t] ? 0.45 : 0.88)
              } else if (saloonFrontLens && saloonFrontLens[t]) {
                [r, g, b] = saloonFrontLens[t]
                a = Math.max(a, 0.98)
                ruleId[t] = RULE_ID['front-lens-proc']
              } else if (!pbrClusters) {
                if (fringe[t] || isUpperBrow) {
                  a = Math.max(a, 0.96)
                  r = 26; g = 30; b = 36
                } else {
                  const lift = Math.min(220, Math.round(Math.max(82, r * 0.92 + (l2 > 0.16 ? 18 : 8))))
                  r = lift; g = Math.min(224, lift + 2); b = Math.min(228, lift + 5)
                }
              } else if (pbrFrontLens && pbrFrontLens[t]) {
                [r, g, b] = pbrFrontLens[t]
                a = pbrFrontAlpha ? pbrFrontAlpha[t] : Math.max(a, 0.98)
                ruleId[t] = RULE_ID['front-lens-proc']
              } else if (isAmberBrow) {
                a = Math.max(a, 0.96)
                r = 248; g = 172; b = 52
                ruleId[t] = RULE_ID['front-lens-proc']
              } else if (isUpperBrow || fringe[t] || isDiffuseGlare) {
                a = Math.max(a, 0.96)
                r = 16; g = 20; b = 26
              } else if (l2 > 0.22) {
                const ramp = Math.max(0, Math.min(1, (l2 - 0.22) / 0.36))
                const lift = Math.min(198, Math.round(r * 0.88 + ramp * (r * 0.08 + 12)))
                r = lift; g = Math.min(200, lift + 2); b = Math.min(202, lift + 4)
              }
            }
          }
          // Sub-voxel anti-aliasing feather along borders where TRIM or LAMP meets PAINT (underlying voxel is paintKind):
          if (fringe[t] && (cls[t] === TRIM || cls[t] === LAMP) && a > 0) {
            let pNbr = 0
            if (x > 0 && isPaint[t - 1]) pNbr++
            if (x + 1 < W && isPaint[t + 1]) pNbr++
            if (y > 0 && isPaint[t - W]) pNbr++
            if (y + 1 < H && isPaint[t + W]) pNbr++
            if (pNbr >= 1) {
              a *= pNbr === 1 ? 0.78 : pNbr === 2 ? 0.52 : 0.30
            }
          }
        }
        if (a <= 0) continue
        const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
        atlas[o] = Math.round(r); atlas[o + 1] = Math.round(g); atlas[o + 2] = Math.round(b); atlas[o + 3] = Math.round(a * 255)
      }
    }
    // Polish PBR SUV rear bumper details (crisp 2x2-SSAA twin chrome exhaust tips, brushed silver center diffuser
    // skid plate, & clean symmetrical horizontal ruby reflectors) matching `raw-glb-rear.png` (#262).
    if (name === 'rear' && pbrClusters) {
      const clamp01 = (q) => Math.max(0, Math.min(1, q))
      const sm = (a, b, q) => { const tt = clamp01((q - a) / (b - a)); return tt * tt * (3 - 2 * tt) }
      // 1. Clean symmetrical brushed-silver rear center skid plate (`|x - W*0.5| <= 0.19*W`, `y = 0.19..0.28*H`)
      //    and twin round chrome exhaust tips (`|x - W*0.5| = 0.232*W`, `y = 0.232*H`, radius ~9.5 texels).
      const cxM = W * 0.5
      const exCy = H * 0.232, exR = Math.max(7, Math.round(W * 0.026))
      const skidY0 = Math.round(H * 0.195), skidY1 = Math.round(H * 0.285)
      for (let y = Math.max(2, Math.floor(H * 0.16)); y <= Math.min(H - 2, Math.ceil(H * 0.32)); y++) {
        for (let x = Math.max(2, Math.floor(W * 0.18)); x <= Math.min(W - 2, Math.ceil(W * 0.82)); x++) {
          const t = y * W + x
          if (cls[t] !== TRIM) continue
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          let sr = 0, sg = 0, sb = 0, hit = 0
          for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
            const px = x + ox, py = y + oy
            const dxC = Math.abs(px - cxM)
            // Center trapezoidal brushed-silver skid plate
            const vSkid = (py - skidY0) / Math.max(1, skidY1 - skidY0)
            const halfSkid = W * (0.188 - 0.025 * clamp01(vSkid))
            const inSkid = vSkid >= 0 && vSkid <= 1 && dxC <= halfSkid
            if (inSkid) {
              const bev = sm(0, 0.14, vSkid) * sm(0, 0.14, 1 - vSkid) * sm(0, 2.5, halfSkid - dxC)
              const val = 116 + 44 * bev * (0.85 + 0.15 * vSkid)
              sr += val; sg += val + 2; sb += val + 5; hit++
              continue
            }
            // Twin round satin-chrome exhaust tips
            const dEx = Math.hypot(dxC - W * 0.228, py - exCy) / exR
            if (dEx <= 1.12) {
              const outerRing = sm(0.72, 0.84, dEx) * (1 - sm(0.98, 1.12, dEx))
              const innerBore = 1 - sm(0.68, 0.80, dEx)
              const topSpec = 0.65 + 0.35 * clamp01((py - exCy) / exR + 0.4)
              const cr = 22 * (1 - outerRing - innerBore) + (176 * topSpec) * outerRing + 8 * innerBore
              const cg = 24 * (1 - outerRing - innerBore) + (180 * topSpec) * outerRing + 9 * innerBore
              const cb = 28 * (1 - outerRing - innerBore) + (188 * topSpec) * outerRing + 11 * innerBore
              sr += cr; sg += cg; sb += cb; hit++
            }
          }
          if (hit > 0) {
            const inv = 1 / 4
            const keep = (4 - hit) * inv
            atlas[o] = Math.round(atlas[o] * keep + sr * inv)
            atlas[o + 1] = Math.round(atlas[o + 1] * keep + sg * inv)
            atlas[o + 2] = Math.round(atlas[o + 2] * keep + sb * inv)
            atlas[o + 3] = 255
          }
        }
      }
      // 2. Smooth 2x2-SSAA symmetrical ruby lower-bumper reflectors (eliminating jagged GLB edges & inner shadow dot).
      let refY0 = H, refY1 = -1, refD0 = W, refD1 = -1
      for (let y = Math.floor(H * 0.28); y <= Math.floor(H * 0.42); y++) {
        for (let x = 0; x < W; x++) {
          const t = y * W + x
          if (cls[t] === TRIM && rgba[t * 4] > rgba[t * 4 + 1] * 1.4 && rgba[t * 4] > 65) {
            const dx = Math.abs(x - cxM)
            if (dx >= W * 0.18 && dx <= W * 0.42) {
              if (y < refY0) refY0 = y; if (y > refY1) refY1 = y
              if (dx < refD0) refD0 = dx; if (dx > refD1) refD1 = dx
            }
          }
        }
      }
      if (refY1 > refY0 && refD1 > refD0 + 10) {
        const refCy = (refY0 + refY1) * 0.5, refHh = Math.max(2.2, (refY1 - refY0) * 0.44)
        const refCxD = (refD0 + refD1) * 0.5, refHw = Math.max(8, (refD1 - refD0) * 0.48)
        for (let y = Math.max(0, Math.floor(refY0 - 2)); y <= Math.min(H - 1, Math.ceil(refY1 + 2)); y++) {
          for (let x = 0; x < W; x++) {
            const dxC = Math.abs(x - cxM)
            if (dxC < refD0 - 3 || dxC > refD1 + 3) continue
            const t = y * W + x
            if (cls[t] === NONE) continue
            const qx = Math.abs(dxC - refCxD) - (refHw - refHh)
            const qy = Math.abs(y - refCy)
            const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - refHh
            const cov = 1 - sm(-0.7, 0.7, sdf)
            const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
            if (cov > 0.04) {
              const hi = 1 - sm(0, refHh, Math.abs(y - (refCy + refHh * 0.2)))
              atlas[o] = Math.round(204 + 42 * hi)
              atlas[o + 1] = Math.round(20 + 24 * hi)
              atlas[o + 2] = Math.round(18 + 18 * hi)
              atlas[o + 3] = Math.round(cov * 255)
            } else if (cls[t] === TRIM && y > refCy - refHh * 1.4 && rgba[t * 4] > rgba[t * 4 + 1] * 1.35) {
              atlas[o + 3] = 0
            }
          }
        }
      }
      // 3. Razor-smooth symmetrical lower rear diffuser upper arch curve (`y = 0.25..0.38*H`), erasing stair-stepped
      //    black teeth biting up into painted rear bumper under the plate and ruby reflectors!
      const diffTopCenter = H * 0.342
      const diffTopOuter = H * 0.285
      for (let y = Math.floor(H * 0.25); y <= Math.ceil(H * 0.38); y++) {
        for (let x = Math.floor(W * 0.14); x <= Math.ceil(W * 0.86); x++) {
          const t = y * W + x
          if (cls[t] === NONE || cls[t] === LAMP) continue
          const dxC = Math.abs(x - cxM)
          if (refY1 > refY0 && y >= refY0 - 2 && y <= refY1 + 2 && dxC >= refD0 - 3 && dxC <= refD1 + 3) continue
          const archT = 1 - sm(W * 0.215, W * 0.315, dxC)
          const archY = diffTopOuter + (diffTopCenter - diffTopOuter) * archT
          const cov = 1 - sm(-0.85, 0.85, y - archY)
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          if (cov <= 0.02) {
            if (cls[t] === TRIM) atlas[o + 3] = 0
          } else if (cov < 0.98) {
            atlas[o] = 24; atlas[o + 1] = 26; atlas[o + 2] = 30; atlas[o + 3] = Math.round(cov * 255)
          } else if (cls[t] === PAINT) {
            atlas[o] = 24; atlas[o + 1] = 26; atlas[o + 2] = 30; atlas[o + 3] = 255
          }
        }
      }
    }
    // Synthesize razor-straight 2x2-SSAA symmetrical brushed-chrome twin-kidney grille + 7 crisp vertical double-slats
    // per kidney on PBR front views (eliminating wavy AI-GLB bars & broken chrome surrounds, #262)!
    if (name === 'front' && pbrClusters) {
      const clamp01 = (q) => Math.max(0, Math.min(1, q))
      const sm = (a, b, q) => { const tt = clamp01((q - a) / (b - a)); return tt * tt * (3 - 2 * tt) }
      const cxM = W * 0.5
      let gxMax = 0, gyMin = H, gyMax = -1
      for (let y = Math.floor(H * 0.35); y <= Math.floor(H * 0.55); y++) {
        for (let x = Math.floor(W * 0.31); x <= Math.ceil(W * 0.69); x++) {
          if (cls[y * W + x] === TRIM) {
            const dx = Math.abs(x - cxM)
            if (dx > gxMax) gxMax = dx
            if (y < gyMin) gyMin = y
            if (y > gyMax) gyMax = y
          }
        }
      }
      if (gyMax > gyMin + 12 && gxMax > 24) {
        const gY0 = gyMin + 1.5, gY1 = gyMax - 0.5
        const gMidY = (gY0 + gY1) * 0.5, gHh = (gY1 - gY0) * 0.5
        const kidIn = 2.6
        const kidOut = Math.min(W * 0.175, gxMax - 1.0)
        const kidW = kidOut - kidIn
        const kidCx = (kidIn + kidOut) * 0.5
        const kidHw = kidW * 0.5
        const frameW = Math.max(2.6, kidW * 0.085)
        const cornerR = Math.min(kidHw * 0.44, gHh * 0.42)
        const kidneySdf = (dxC, py) => {
          const u = (dxC - kidCx) / Math.max(1, kidHw)
          const v = (py - gMidY) / Math.max(1, gHh)
          const topDip = -0.10 * clamp01((-u - 0.25) / 0.75) + 0.06 * (1 - u * u)
          const botRise = 0.08 * clamp01((u - 0.35) / 0.65)
          const hw = kidHw * (1 - 0.06 * clamp01(-v))
          const hh = gHh * (1 + topDip - botRise)
          const cy = gMidY + (topDip + botRise) * gHh * 0.5
          const qx = Math.abs(dxC - kidCx) - (hw - cornerR)
          const qy = Math.abs(py - cy) - (hh - cornerR)
          return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cornerR
        }
        for (let y = Math.max(0, Math.floor(gY0 - 4)); y <= Math.min(H - 1, Math.ceil(gY1 + 4)); y++) {
          for (let x = Math.max(0, Math.floor(cxM - kidOut - 5)); x <= Math.min(W - 1, Math.ceil(cxM + kidOut + 5)); x++) {
            const t = y * W + x
            if (cls[t] === NONE || cls[t] === LAMP) continue
            const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
            let sr = 0, sg = 0, sb = 0, sa = 0
            for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
              const px = x + ox, py = y + oy
              const dxC = Math.abs(px - cxM)
              const d = kidneySdf(dxC, py)
              const outerCov = 1 - sm(-0.65, 0.65, d)
              if (outerCov <= 0.001) continue
              const inRim = d >= -frameW
              const vNorm = clamp01((py - gY0) / Math.max(1, gY1 - gY0))
              let cr, cg, cb
              if (inRim) {
                const rimBevel = 1 - Math.abs((d + frameW * 0.5) / (frameW * 0.5))
                const sheen = (144 + 56 * rimBevel) * (0.78 + 0.22 * vNorm)
                cr = sheen; cg = sheen + 3; cb = sheen + 8
              } else {
                const slatU = (dxC - (kidIn + frameW * 0.6)) / Math.max(1, (kidOut - frameW * 0.6) - (kidIn + frameW * 0.6))
                const nSlats = 7
                const cell = slatU * nSlats
                const frac = Math.abs(cell - Math.floor(cell) - 0.5) * 2
                const onSlat = slatU > 0.02 && slatU < 0.98 ? (1 - sm(0.24, 0.44, frac)) : 0
                const slatFront = slatU > 0.02 && slatU < 0.98 ? (1 - sm(0.08, 0.24, frac)) : 0
                const recessShade = 0.72 + 0.28 * vNorm
                const slatVal = (42 + 132 * slatFront) * recessShade
                cr = 12 * (1 - onSlat) + slatVal * onSlat
                cg = 13 * (1 - onSlat) + (slatVal + 3) * onSlat
                cb = 16 * (1 - onSlat) + (slatVal + 7) * onSlat
              }
              sr += cr * outerCov; sg += cg * outerCov; sb += cb * outerCov; sa += outerCov
            }
            if (sa > 0.04) {
              const inv = 1 / sa
              atlas[o] = Math.min(255, Math.round(sr * inv))
              atlas[o + 1] = Math.min(255, Math.round(sg * inv))
              atlas[o + 2] = Math.min(255, Math.round(sb * inv))
              atlas[o + 3] = Math.min(255, Math.round(sa * 0.25 * 255))
            } else if (cls[t] === TRIM) {
              atlas[o + 3] = 0
            }
          }
        }
      }
      // 2. Clean outer vertical fender-arch strips (`|x-cxM| > 0.39*W, y = 0.26..0.58*H`), tiny dark bumper cracks
      //    below the kidneys (`y = 0.24..0.39*H`), and synthesize a crisp 2x2-SSAA brushed-silver lower front skid plate!
      for (let y = Math.floor(H * 0.26); y <= Math.ceil(H * 0.58); y++) {
        for (let x = 0; x < W; x++) {
          if (Math.abs(x - cxM) <= W * 0.375) continue
          const t = y * W + x
          if (cls[t] === LAMP) continue
          atlas[((sy + y) * DETAIL_SIZE[0] + sx + x) * 4 + 3] = 0
        }
      }
      const frontCrack = new Uint8Array(n)
      for (let y = Math.floor(H * 0.24); y <= Math.ceil(H * 0.39); y++) {
        for (let x = Math.floor(W * 0.18); x <= Math.ceil(W * 0.82); x++) {
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          if (atlas[o + 3] > 20 && cls[y * W + x] !== LAMP) frontCrack[y * W + x] = 1
        }
      }
      for (const part of partsOf(frontCrack, W, H)) {
        if (part.texels.length < 110) {
          for (const t of part.texels) {
            const px = t % W, py = (t - px) / W
            atlas[((sy + py) * DETAIL_SIZE[0] + sx + px) * 4 + 3] = 0
          }
        }
      }
      // 2b. Synthesize razor-smooth 2x2-SSAA symmetrical front bumper corner fog-light intakes & clean center lower air dam
      //     (erasing jagged raw-GLB black teeth biting into the painted front bumper cheeks!).
      for (let y = Math.max(2, Math.floor(H * 0.14)); y <= Math.min(H - 2, Math.ceil(H * 0.37)); y++) {
        for (let x = Math.max(2, Math.floor(W * 0.04)); x <= Math.min(W - 2, Math.ceil(W * 0.96)); x++) {
          const t = y * W + x
          if (cls[t] === NONE || cls[t] === LAMP) continue
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          let sr = 0, sg = 0, sb = 0, sa = 0
          for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
            const px = x + ox, py = y + oy
            const dxC = Math.abs(px - cxM)
            const vFog = (py - H * 0.160) / (H * 0.182)
            // Symmetrical outer corner fog intake: sport-tapered rounded trapezoid
            const fogIn = W * (0.272 + 0.044 * clamp01(vFog))
            const fogOut = W * (0.442 - 0.014 * clamp01(vFog))
            const fogCx = (fogIn + fogOut) * 0.5, fogHw = Math.max(4, (fogOut - fogIn) * 0.5)
            const fogCy = H * 0.251, fogHh = H * 0.091
            const fogR = Math.min(fogHw * 0.34, fogHh * 0.38)
            const fqx = Math.abs(dxC - fogCx) - (fogHw - fogR)
            const fqy = Math.abs(py - fogCy) - (fogHh - fogR)
            const dFog = Math.hypot(Math.max(fqx, 0), Math.max(fqy, 0)) + Math.min(Math.max(fqx, fqy), 0) - fogR
            // Clean symmetrical center lower radiator intake slot right above the silver skid plate
            const cenHw = W * (0.228 - 0.014 * clamp01((py - H * 0.215) / (H * 0.085)))
            const cenCy = H * 0.256, cenHh = H * 0.036, cenR = 3.2
            const cqx = dxC - (cenHw - cenR)
            const cqy = Math.abs(py - cenCy) - (cenHh - cenR)
            const dCen = Math.hypot(Math.max(cqx, 0), Math.max(cqy, 0)) + Math.min(Math.max(cqx, cqy), 0) - cenR
            const covFog = 1 - sm(-0.75, 0.75, dFog)
            const covCen = 1 - sm(-0.75, 0.75, dCen)
            const cov = Math.max(covFog, covCen)
            if (cov > 0.01) {
              // Subtle horizontal satin-dark fog bezel blade inside the corner intakes
              const barBand = covFog > 0.5 ? (1 - sm(1.4, 3.0, Math.abs(py - H * 0.285))) * (1 - sm(-4, -1.5, dFog)) : 0
              const rimBevel = covFog > 0.5 ? sm(-3.2, -0.8, dFog) : 0
              const vCol = 18 + 20 * barBand + 12 * rimBevel
              sr += vCol * cov; sg += (vCol + 2) * cov; sb += (vCol + 5) * cov; sa += cov
            }
          }
          if (sa > 0.04) {
            const inv = 1 / sa
            atlas[o] = Math.round(sr * inv)
            atlas[o + 1] = Math.round(sg * inv)
            atlas[o + 2] = Math.round(sb * inv)
            atlas[o + 3] = Math.min(255, Math.round(sa * 0.25 * 255))
          } else if (y >= H * 0.205 && cls[t] === TRIM) {
            // Erase stray black teeth protruding into painted bumper cheeks above/beside the crisp intakes!
            atlas[o + 3] = 0
          }
        }
      }
      const fSkidY0 = Math.round(H * 0.155), fSkidY1 = Math.round(H * 0.228)
      for (let y = Math.max(2, fSkidY0 - 2); y <= Math.min(H - 2, fSkidY1 + 2); y++) {
        for (let x = Math.floor(W * 0.24); x <= Math.ceil(W * 0.76); x++) {
          const t = y * W + x
          if (cls[t] === NONE || cls[t] === LAMP) continue
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          let sr = 0, sg = 0, sb = 0, hit = 0
          for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
            const px = x + ox, py = y + oy
            const dxC = Math.abs(px - cxM)
            const vSkid = (py - fSkidY0) / Math.max(1, fSkidY1 - fSkidY0)
            const halfSkid = W * (0.226 - 0.022 * clamp01(vSkid))
            if (vSkid >= 0 && vSkid <= 1 && dxC <= halfSkid) {
              const bev = sm(0, 0.18, vSkid) * sm(0, 0.18, 1 - vSkid) * sm(0, 2.5, halfSkid - dxC)
              const val = 118 + 46 * bev * (0.85 + 0.15 * vSkid)
              sr += val; sg += val + 2; sb += val + 5; hit++
            }
          }
          if (hit > 0) {
            const inv = 1 / 4, keep = (4 - hit) * inv
            atlas[o] = Math.round(atlas[o] * keep + sr * inv)
            atlas[o + 1] = Math.round(atlas[o + 1] * keep + sg * inv)
            atlas[o + 2] = Math.round(atlas[o + 2] * keep + sb * inv)
            atlas[o + 3] = 255
          }
        }
      }
    }
    // Scrub disconnected dark windshield/hatch shadow blobs peeking around curved A/D-pillars on PBR side views
    // (preserving BOTH door handles, main side-window greenhouse, bright silver roof rail, and shark-fin antenna, #262).
    if ((name === 'right' || name === 'left') && pbrClusters) {
      const upperDark = new Uint8Array(n)
      const yCut = Math.floor(H * 0.63)
      for (let y = yCut; y < H; y++) for (let x = 0; x < W; x++) {
        const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
        if (atlas[o + 3] <= 20 || cls[y * W + x] === LAMP) continue
        const l0 = (0.299 * atlas[o] + 0.587 * atlas[o + 1] + 0.114 * atlas[o + 2]) / 255
        if (l0 < 0.40) upperDark[y * W + x] = 1
      }
      const upperParts = partsOf(upperDark, W, H)
      let largestLen = 0
      for (const p of upperParts) if (p.texels.length > largestLen) largestLen = p.texels.length
      for (const part of upperParts) {
        if (part.texels.length >= largestLen * 0.45) continue // keep main side-window greenhouse
        const isSharkFin = part.y1 >= H * 0.90 && (part.x1 - part.x0) < W * 0.08
        if (!isSharkFin) {
          for (const t of part.texels) {
            const px = t % W, py = (t - px) / W
            atlas[((sy + py) * DETAIL_SIZE[0] + sx + px) * 4 + 3] = 0
          }
        }
      }
    }
    // Erase narrow disconnected D-pillar side-glass slivers (`|x-cxM| = 0.29..0.42*W, y > 0.56*H`) AND
    // dark corner dots on the curved painted outer edges of the rear spoiler (`y >= 0.78*H, |x-cxM| >= 0.25*W`).
    if (name === 'rear' && pbrClusters) {
      const cxM = W * 0.5
      for (let y = Math.floor(H * 0.56); y < H; y++) for (let x = 0; x < W; x++) {
        const dx = Math.abs(x - cxM)
        const inSliver = dx > W * 0.29 && dx < W * 0.42
        const inSpoilerCorner = y >= H * 0.78 && dx >= W * 0.25
        if (!inSliver && !inSpoilerCorner) continue
        const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
        if (atlas[o + 3] <= 20) continue
        const k0 = cls[y * W + x]
        if (k0 === LAMP || (inSpoilerCorner && k0 === GLASS)) continue
        const l0 = (0.299 * atlas[o] + 0.587 * atlas[o + 1] + 0.114 * atlas[o + 2]) / 255
        if (l0 < 0.38) atlas[o + 3] = 0
      }
    }
    // Scrub tiny isolated dark shadow specks on center roof panel AND side-window black bleed outside the roof rails
    // on PBR `top` views (preserving windshield, rear hatch, shark-fin antenna & silver roof rails, #262).
    if (name === 'top' && pbrClusters) {
      for (let y = 0; y < H; y++) {
        if (y >= H * 0.215 && y <= H * 0.785) continue
        for (let x = Math.floor(W * 0.13); x <= Math.ceil(W * 0.68); x++) {
          if (cls[y * W + x] === LAMP) continue
          atlas[((sy + y) * DETAIL_SIZE[0] + sx + x) * 4 + 3] = 0
        }
      }
      const roofDark = new Uint8Array(n)
      for (let y = Math.floor(H * 0.28); y <= Math.floor(H * 0.72); y++) {
        for (let x = Math.floor(W * 0.24); x <= Math.floor(W * 0.56); x++) {
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          if (atlas[o + 3] > 20 && cls[y * W + x] !== GLASS) roofDark[y * W + x] = 1
        }
      }
      for (const part of partsOf(roofDark, W, H)) {
        if (part.texels.length < 48) {
          for (const t of part.texels) {
            const px = t % W, py = (t - px) / W
            atlas[((sy + py) * DETAIL_SIZE[0] + sx + px) * 4 + 3] = 0
          }
        }
      }
    }
    // Render a crisp California-style license plate (`8VXL415`) on the rear tailgate/bumper recess using 2x2-SSAA vector strokes.
    if (name === 'rear') {
      const plateMask = new Uint8Array(n)
      const isSuvRear = brand === 'richter' || pbrClusters
      const pxMin = Math.floor(W * 0.34), pxMax = Math.ceil(W * 0.66)
      const pyMin = Math.floor(H * (isSuvRear ? 0.40 : 0.24)), pyMax = Math.ceil(H * 0.55)
      for (let y = pyMin; y <= pyMax; y++) for (let x = pxMin; x <= pxMax; x++) {
        const t = y * W + x
        if (cls[t] === TRIM && (isSuvRear || lum[t] > 0.22)) plateMask[t] = 1
      }
      let bestPlate = maskPlateRect ?? null
      if (!bestPlate) for (const part of partsOf(plateMask, W, H)) {
        const pw = part.x1 - part.x0 + 1, ph = part.y1 - part.y0 + 1
        if (pw >= 24 && ph >= 8 && Math.abs((part.x0 + part.x1) * 0.5 - W * 0.5) < W * 0.07) {
          if (!bestPlate || part.texels.length > bestPlate.texels.length) bestPlate = part
        }
      }
      if (!bestPlate && badges) {
        const halfW = isSuvRear ? 30 : 24, halfH = isSuvRear ? 8 : 6, cxP = W >> 1
        const cyP = Math.round(H * (isSuvRear ? 0.49 : brand === 'marconi' ? 0.36 : 0))
        if (cyP > 0 && cyP - halfH >= 2 && cyP + halfH < H - 2 && cls[cyP * W + cxP] !== NONE) {
          bestPlate = { x0: cxP - halfW, x1: cxP + halfW, y0: cyP - halfH, y1: cyP + halfH }
        }
      }
      if (bestPlate) {
        const px0 = Math.max(0, bestPlate.x0 - 2), px1 = Math.min(W - 1, bestPlate.x1 + 2)
        const py0 = Math.max(0, bestPlate.y0 - 1), py1 = Math.min(H - 1, bestPlate.y1 + 1)
        classified[name].plateRect = [px0, px1, py0, py1]
        const pw = px1 - px0 + 1, ph = py1 - py0 + 1
        const innerW = Math.max(8, pw - 2), innerH = Math.max(4, ph - 2)
        const hdrH = Math.max(2.5, Math.min(5.2, innerH * 0.26))
        const chars = '8VXL415'
        const pCx = (px0 + px1) * 0.5
        const segD = (px, py, ax, ay, bx, by) => {
          const abx = bx - ax, aby = by - ay
          const tt = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / Math.max(1e-8, abx * abx + aby * aby)))
          return Math.hypot(px - (ax + abx * tt), py - (ay + aby * tt))
        }
        // Signed-distance vector glyph library in normalized cell u in [0, 1], v in [0, 1] (v=0 top .. v=1 bottom).
        const glyphDist = (ch, u, v) => {
          if (ch === '8') {
            const top = Math.abs(Math.hypot((u - 0.5) / 0.34, (v - 0.26) / 0.24) - 1) * 0.28
            const bot = Math.abs(Math.hypot((u - 0.5) / 0.37, (v - 0.72) / 0.26) - 1) * 0.30
            return Math.min(top, bot)
          }
          if (ch === 'V') return Math.min(segD(u, v, 0.14, 0.06, 0.50, 0.94), segD(u, v, 0.86, 0.06, 0.50, 0.94))
          if (ch === 'X') return Math.min(segD(u, v, 0.15, 0.06, 0.85, 0.94), segD(u, v, 0.85, 0.06, 0.15, 0.94))
          if (ch === 'L') return Math.min(segD(u, v, 0.20, 0.06, 0.20, 0.93), segD(u, v, 0.20, 0.93, 0.84, 0.93))
          if (ch === '4') return Math.min(segD(u, v, 0.68, 0.06, 0.14, 0.66), segD(u, v, 0.14, 0.66, 0.88, 0.66), segD(u, v, 0.68, 0.06, 0.68, 0.94))
          if (ch === '1') return Math.min(segD(u, v, 0.52, 0.06, 0.52, 0.93), segD(u, v, 0.26, 0.22, 0.52, 0.06), segD(u, v, 0.24, 0.93, 0.80, 0.93))
          if (ch === '5') {
            const top = segD(u, v, 0.82, 0.08, 0.22, 0.08)
            const stem = segD(u, v, 0.22, 0.08, 0.20, 0.46)
            const belly = u >= 0.16 && v >= 0.38 ? Math.abs(Math.hypot((u - 0.48) / 0.36, (v - 0.69) / 0.25) - 1) * 0.29 : 9
            const mid = segD(u, v, 0.20, 0.46, 0.56, 0.45)
            const bot = segD(u, v, 0.18, 0.92, 0.52, 0.93)
            return Math.min(top, stem, belly, mid, bot)
          }
          return 9
        }
        const padX = Math.max(2.5, innerW * 0.07)
        const textSpanW = Math.max(7, innerW - padX * 2)
        const cellStep = textSpanW / chars.length
        const glyphW = cellStep * 0.80
        const textYHi = py1 - 1 - hdrH - 0.6
        const textYLo = py0 + 1.4
        const textH = Math.max(3.5, textYHi - textYLo)
        for (let y = py0; y <= py1; y++) {
          for (let x = px0; x <= px1; x++) {
            const border = x === px0 || x === px1 || y === py0 || y === py1
            if (border) {
              const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
              atlas[o] = 24; atlas[o + 1] = 26; atlas[o + 2] = 30; atlas[o + 3] = 255
              ruleId[y * W + x] = RULE_ID['plate-stamp']
              continue
            }
            let sr = 0, sg = 0, sb = 0
            for (const oy of [-0.25, 0.25]) for (const ox of [-0.25, 0.25]) {
              const px = x + ox, py = y + oy
              // Subtle off-white enameled plate aluminum with slight upper header tint
              let pr = 236, pg = 238, pb = 242
              if (py >= py1 - hdrH - 0.3) {
                if (px <= px0 + 4.4 && py >= py1 - Math.max(2.0, hdrH - 0.6)) { pr = 34; pg = 72; pb = 166 }
                else if (px >= px1 - 4.4 && py >= py1 - Math.max(2.0, hdrH - 0.6)) { pr = 216; pg = 168; pb = 32 }
                else if (Math.abs(py - (py1 - 1.8)) < 0.72 && Math.abs(px - pCx) <= innerW * 0.25) { pr = 194; pg = 26; pb = 34 }
              } else if (py >= textYLo - 0.5 && py <= textYHi + 0.5) {
                const lx = px - (px0 + 1 + padX)
                const ci = Math.floor(lx / cellStep)
                if (ci >= 0 && ci < chars.length) {
                  const u = (lx - ci * cellStep - (cellStep - glyphW) * 0.5) / glyphW
                  const v = (textYHi - py) / textH
                  if (u >= -0.15 && u <= 1.15 && v >= -0.1 && v <= 1.1) {
                    const dG = glyphDist(chars[ci], u, v)
                    const stroke = 0.145
                    const cov = Math.max(0, Math.min(1, (stroke + 0.06 - dG) / 0.12))
                    pr = pr + (16 - pr) * cov
                    pg = pg + (44 - pg) * cov
                    pb = pb + (116 - pb) * cov
                  }
                }
              }
              sr += pr; sg += pg; sb += pb
            }
            const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
            atlas[o] = Math.round(sr * 0.25); atlas[o + 1] = Math.round(sg * 0.25); atlas[o + 2] = Math.round(sb * 0.25); atlas[o + 3] = 255
            ruleId[y * W + x] = RULE_ID['plate-stamp']
          }
        }
      }
    }
    const extraClearRect = classified[name].extraClearRect
    if (extraClearRect) {
      const [ex0, ex1, ey0, ey1] = extraClearRect
      for (let y = Math.max(0, ey0); y <= Math.min(H - 1, ey1); y++) {
        for (let x = Math.max(0, ex0); x <= Math.min(W - 1, ex1); x++) {
          const t = y * W + x
          if (cls[t] !== GLASS && cls[t] !== LAMP && cls[t] !== NONE) {
            const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
            atlas[o + 3] = 0
          }
        }
      }
    }
    if (badgeImg && badgeSpot) {
      const rx = Math.ceil(badgeSpot.sizePx * (brand === 'richter' && name === 'front' ? 0.56 : 0.72))
      const ryMult = brand === 'marconi' && (name === 'front' || name === 'top') ? 0.95 : (brand === 'richter' && name === 'front' ? 0.56 : 0.72)
      const ry = Math.ceil(badgeSpot.sizePy * ryMult)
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
      for (let y = Math.max(0, Math.floor(badgeSpot.cy - badgeSpot.sizePy * 0.5)); y <= Math.min(H - 1, Math.ceil(badgeSpot.cy + badgeSpot.sizePy * 0.5)); y++) {
        for (let x = Math.max(0, Math.floor(badgeSpot.cx - badgeSpot.sizePx * 0.5)); x <= Math.min(W - 1, Math.ceil(badgeSpot.cx + badgeSpot.sizePx * 0.5)); x++) {
          const o = ((sy + y) * DETAIL_SIZE[0] + sx + x) * 4
          if (atlas[o + 3] > 32 && ruleId[y * W + x] !== RULE_ID['mask-badge']) ruleId[y * W + x] = RULE_ID['badge-stamp']
        }
      }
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

  // Write exact 3D procedural badge metadata for Richter K3 into unused atlas metadata row y = 1038 (x = 1032..1039, A=255)
  // so pieces.ts renders infinite-resolution OEM-proportioned PBR metallic Ref-1 roundels flush on nose & tailgate!
  if (brand === 'richter') {
    const writeBadgeMeta = (slotX, spot, radMult) => {
      if (!spot || !Number.isFinite(spot.x3d)) return
      const nLen = Math.hypot(spot.nx || 0, spot.ny || 0) || 1
      const nx = (spot.nx || 0) / nLen, ny = (spot.ny || 0) / nLen
      const rad = spot.sizePx * radMult
      const bx = Math.max(0, Math.min(65535, Math.round(spot.x3d)))
      const by = Math.max(0, Math.min(65535, Math.round(spot.cy)))
      const bz = Math.max(0, Math.min(65535, Math.round(spot.cx)))
      const o0 = (1038 * DETAIL_SIZE[0] + slotX) * 4
      atlas[o0] = 1
      atlas[o0 + 1] = Math.min(255, Math.round(rad * 4))
      atlas[o0 + 2] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)))
      atlas[o0 + 3] = 255
      const o1 = (1038 * DETAIL_SIZE[0] + slotX + 1) * 4
      atlas[o1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)))
      atlas[o1 + 1] = (bx >> 8) & 255
      atlas[o1 + 2] = bx & 255
      atlas[o1 + 3] = 255
      const o2 = (1038 * DETAIL_SIZE[0] + slotX + 2) * 4
      atlas[o2] = (by >> 8) & 255
      atlas[o2 + 1] = by & 255
      atlas[o2 + 2] = (bz >> 8) & 255
      atlas[o2 + 3] = 255
      const o3 = (1038 * DETAIL_SIZE[0] + slotX + 3) * 4
      atlas[o3] = bz & 255
      atlas[o3 + 1] = 0
      atlas[o3 + 2] = 0
      atlas[o3 + 3] = 255
    }
    writeBadgeMeta(1032, classified.front?.badgeSpot, 0.45)
    writeBadgeMeta(1036, classified.rear?.badgeSpot, 0.46)
  }

  // 4. Rebase shell cells to agree with the 5-view classification (symmetric L/R) + carve recessed wheel wells.
  const rebased = rebaseBakedCells(kinds, size, classes, paintKind, Boolean(preparedWells))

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
    voxelRule: rebased.voxelRule,
    wells,
    paintKind,
    paintRgb,
    paintRough,
    paintMetal,
    hasMR,
    pictureOf,
    // Each view's classes beside its colour, PBR texels, and rule attribution (#262, #630).
    views: Object.fromEntries(VIEW_NAMES.map((name) => [name, {
      W: classified[name].W,
      H: classified[name].H,
      cls: classified[name].cls,
      ruleId: classified[name].ruleId,
      rgba: classified[name].rgba,
      mr: classified[name].mr,
      badgeSpot: classified[name].badgeSpot,
      plateRect: classified[name].plateRect,
    }])),
  }
}

/**
 * Colours outside surface voxels from the 5-view material classification (symmetric L/R) and carves recessed wheel
 * arch wells around the tyres while leaving the tyre cylinders intact for `wheels.ts` `carveWheelWells`.
 */
function rebaseBakedCells(kinds, [w, h, d], classes, paintKind, prepared = false) {
  // Initialize every solid voxel to `paintKind` (never leaving `bake.rs`'s light-grey placeholder `1420` on
  // downward-facing mirror undersides, A-pillar overhangs, or headlight rims where 5-view weights sum near zero).
  const out = new Uint16Array(kinds.length)
  const voxelRule = new Uint8Array(kinds.length)
  for (let i = 0; i < kinds.length; i++) if (kinds[i]) { out[i] = paintKind; voxelRule[i] = VOXEL_RULE_ID['initial-paint'] }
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
  const symShares = new Map()
  for (const [i] of shares) symShares.set(i, both(i))
  const hasPaintNbr = (x, y, z) => {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const xx = x + dx, yy = y + dy, zz = z + dz
      if (xx < 0 || yy < 0 || zz < 0 || xx >= w || yy >= h || zz >= d) continue
      const ns = symShares.get((yy * d + zz) * w + xx)
      if (ns && ns[0] > 0.04 * ns[4]) return true
    }
    return false
  }

  // Assign cell kinds cleanly without 2.5 cm stair-stepped black teeth: keep ALL exterior body-adjacent trim zones
  // (A/B/C-pillars, window surrounds, mirror stalks/caps, door handles, roof rails, fender arch lips, lower sills,
  // and front/rear bumper fascias) as `paintKind` so `pieces.ts` projects the 6.25 mm anti-aliased detail atlas
  // smoothly over continuous painted shells with zero coarse 2.5 cm black notches (#262).
  for (const [i, s] of symShares) {
    if (behindMirror[i]) { out[i] = TRIM_KIND; voxelRule[i] = VOXEL_RULE_ID['behind-mirror-trim']; counts.trim++; continue }
    if (s[4] < 0.35) { out[i] = paintKind; voxelRule[i] = VOXEL_RULE_ID['low-weight-paint']; counts.paint++; continue }
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    const inWingMirrorOuter = (z >= d - 12 || z <= 11) && y >= h * 0.44 && x >= w * 0.46 && x <= w * 0.78
    const inTopRoofRail = y >= h - 7 && x >= w * 0.14 && x <= w * 0.68 && Math.abs(z - d * 0.5) >= d * 0.18
    const inFrontBumperFascia = x >= w * 0.80 && y <= h * 0.46
    const inRearSpoilerCorner = x <= w * 0.16 && y >= h * 0.76 && Math.abs(z - d * 0.5) >= d * 0.24
    const inUpperGreenhouseTrim = y >= h * 0.46 && s[1] < 0.88 * s[4]
    if (inWingMirrorOuter || inTopRoofRail || inFrontBumperFascia || inRearSpoilerCorner || inUpperGreenhouseTrim) {
      out[i] = paintKind
      voxelRule[i] = VOXEL_RULE_ID['trim-guard']
      counts.paint++
    } else if (s[5] >= 0.96 && s[1] >= 0.90 * s[4]) {
      out[i] = GLASS_KIND
      voxelRule[i] = VOXEL_RULE_ID['detail-mask-glass']
      counts.glass++
    } else if (
      (s[2] >= 0.98 * s[4] && s[0] === 0 && !hasPaintNbr(x, y, z)) ||
      (s[2] >= 0.40 * s[4] && x < w * 0.48 && y >= h * 0.65 && Math.abs(z - d * 0.5) < d * 0.14)
    ) {
      out[i] = x >= w * 0.5 ? HEAD_LAMP : TAIL_LAMP
      voxelRule[i] = VOXEL_RULE_ID['lamp-lens']
      counts.lamp++
    } else if (
      s[0] === 0 && s[1] === 0 && s[3] >= 0.99 * s[4] && !hasPaintNbr(x, y, z) && y < h * 0.46
    ) {
      out[i] = TRIM_KIND
      voxelRule[i] = VOXEL_RULE_ID['detail-mask-trim']
      counts.trim++
    } else {
      out[i] = paintKind
      voxelRule[i] = VOXEL_RULE_ID['detail-mask-paint']
      counts.paint++
    }
  }

  if (prepared) return { kinds: out, counts, voxelRule }

  // Wheel arch lining + recessed wheel wells: keep ONLY deep inner-arch cells (`z` inward of outer fender lip)
  // as `LINING_KIND` (`MAT_ROOFING`, which disables detail atlas) so the outer fender arch lip stays smooth `paintKind`!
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
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    if (out[i] === GLASS_KIND || (out[i] & 15) === MAT_LAMP) continue
    // Protect ONLY the upper painted fender arch lip (`y >= 14`), never the lower tyre footprint (`y < 14`)
    // so zero beige paint flecks ever stick out at the bottom of the tyres!
    const inUpperFenderLip = y >= 14 && (z <= 5 || z >= d - 6)
    if (!inUpperFenderLip && wheelHits(x, y) >= 2 * T * T - 2) {
      out[i] = LINING_KIND
      voxelRule[i] = VOXEL_RULE_ID['wheel-arch-lining']
      counts.arch++
    }
  }
  // Ensure deep underbody floor cells (y <= 4, strictly inward of the visible painted rocker sills) are dark roofing lining,
  // while keeping visible side rocker sills & front/rear bumper skid plates on `paintKind` / `TRIM_KIND` so `pictured` stays on!
  for (let y = 0; y <= Math.min(4, h - 1); y++) {
    for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = (y * d + z) * w + x
      if (out[i] && out[i] !== GLASS_KIND && (out[i] & 15) !== MAT_LAMP && !outside(x, y + 1, z)) {
        if (outside(x, y - 1, z) && !outside(x, y, z - 1) && !outside(x, y, z + 1)) {
          const onSkidPlate = (x >= w * 0.86 || x <= w * 0.12) && Math.abs(z - d * 0.5) <= d * 0.28
          out[i] = onSkidPlate ? TRIM_KIND : LINING_KIND
          voxelRule[i] = onSkidPlate ? VOXEL_RULE_ID['skid-plate-trim'] : VOXEL_RULE_ID['underbody-lining']
        }
      }
    }
  }

  // Line the recessed inner wheel-well pocket (`t > face + 1`) as dark roofing lining so ZERO paint peeks behind the 3D
  // tyres, while leaving the outer fender arch lip (`t <= face + 1`) as `paintKind` so 2.5 cm black stair-teeth never
  // chew up the painted fender arch!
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
          // Keep the upper painted fender arch lip (`y >= 14`, `t <= face + 1`) as `paintKind` so 2.5 cm black stair-teeth
          // never chew up the arch, while marking lower tyre-contact voxels (`y < 14`) from `t = 0` so `carveWheelWells`
          // removes 100% of tyre rubber with zero beige flecks under the tires!
          const tStart = y >= 14 ? face + 2 : 0
          for (let t = tStart; t < face + DEEP + 4 && t < d / 2; t++) {
            for (const z of [t, d - 1 - t]) {
              const i = (y * d + z) * w + x
              if (out[i] && out[i] !== GLASS_KIND && (out[i] & 15) !== MAT_LAMP) {
                out[i] = LINING_KIND
                voxelRule[i] = VOXEL_RULE_ID['wheel-well-recess']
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
  for (const i of cut) { out[i] = 0; voxelRule[i] = VOXEL_RULE_ID['air'] }
  for (const i of cut) {
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
      const px = x + a, py = y + b, pz = z + c
      if (px < 0 || py < 0 || pz < 0 || px >= w || py >= h || pz >= d) continue
      const j = (py * d + pz) * w + px
      if (out[j] && !shares.has(j) && out[j] !== GLASS_KIND && (out[j] & 15) !== MAT_LAMP) { out[j] = LINING_KIND; voxelRule[j] = VOXEL_RULE_ID['wheel-well-cut-border'] }
      else if (!out[j] && !cut.has(j) && Math.abs(a) + Math.abs(b) + Math.abs(c) === 1 && !outside(px, py, pz)) { out[j] = LINING_KIND; voxelRule[j] = VOXEL_RULE_ID['wheel-well-cut-border'] }
    }
  }
  // Seal a solid 2-cell-thick dark inner wheelhouse liner drum around & behind each wheel well inside the car's
  // shut interior (!outside) so runtime `carveWheelWells` can never punch a sky/floor crescent gap behind the tires!
  for (const wl of classes.right.wells ?? []) {
    const wx = Math.floor(wl.x), wy = Math.floor(wl.y)
    let face = 0
    while (face < d / 2 && !out[(wy * d + face) * w + wx]) face++
    const Rw = Math.ceil(wl.r * 1.42)
    const rWallIn = (wl.r * 1.12) ** 2
    const rWallOut = (wl.r * 1.38) ** 2
    const rBackOut = (wl.r * 1.34) ** 2
    for (let y = Math.max(wl.ground + 2, 0); y <= Math.min(h - 1, wy + Rw); y++) {
      for (let x = Math.max(0, wx - Rw); x <= Math.min(w - 1, wx + Rw); x++) {
        const d2 = (x + 0.5 - wl.x) ** 2 + (y + 0.5 - wl.y) ** 2
        if (d2 > rWallOut) continue
        const isRadialDrum = d2 >= rWallIn
        const tFrom = isRadialDrum ? face + 2 : face + DEEP
        const tTo = Math.min(Math.floor(d / 2) - 1, face + DEEP + 3)
        for (let t = tFrom; t <= tTo; t++) {
          if (!isRadialDrum && d2 > rBackOut) continue
          for (const z of [t, d - 1 - t]) {
            const i = (y * d + z) * w + x
            if (!out[i] && !cut.has(i) && !outside(x, y, z)) {
              out[i] = LINING_KIND
              voxelRule[i] = VOXEL_RULE_ID['wheel-well-drum']
            }
          }
        }
      }
    }
  }
  counts.well = cut.size
  return { kinds: out, counts, voxelRule }
}

// ── Runs & roles encoding (matching sf/cars.mjs) ──

const leb = (bytes, v) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
export function runsOf(cells) {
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

/**
 * Throw unless the page will draw a record's looks. The page wears only `wornLooks` (the fine outside and the cabin,
 * not the per-2 and per-1 levels) and draws none over living.ts `lookWithin` (`wear`: a console warning, then the hero
 * never loads): their boxes and their exposed faces, so the bake counts exactly those. Called on every finished
 * record: a full bake, a hero-only bake that keeps the old looks, and `cars.mjs --primary-only`, which puts a reused
 * cabin into a fresh record (#584). Returns what it counted, `{ looks: [{ per, size, box, faces }], faces }`. It also
 * holds the seat to `assertEyeBehindWindscreen`, so every record written passes through that check too.
 */
export function assertPageDrawsLooks(record, id) {
  const worn = wornLooks(record?.looks ?? [])
  const counts = worn.map((l) => {
    const box = l.size[0] * l.size[1] * l.size[2]
    return { per: l.per, size: [...l.size], box, faces: exposedFaces(decodeRuns(l, box), l.size) }
  })
  const faces = counts.reduce((a, c) => a + c.faces, 0)
  const over = lookOver(worn, faces)
  if (over) {
    throw new Error(`"${id}" look is more than the page draws: ${over} (the looks it wears: ${counts.map((c) => `per ${c.per} ${c.size.join('x')}: ${c.box} cells, ${c.faces} faces`).join('; ')})`)
  }
  assertEyeBehindWindscreen(record, id)
  return { looks: counts, faces }
}

/** Decodes base64 unsigned-LEB128 palette runs (exact inverse of `runsOf`) into a dense `Uint16Array`. */
export function decodeRuns(r, expectedLen) {
  if (!r || typeof r.runs !== 'string' || !Array.isArray(r.palette)) {
    throw new Error('decodeRuns requires { palette, runs }')
  }
  const bytes = Buffer.from(r.runs, 'base64')
  const out = new Uint16Array(expectedLen)
  let at = 0
  let i = 0
  const readLeb = () => {
    let v = 0
    let shift = 1
    let b = 0
    do {
      b = bytes[i++]
      v += (b & 127) * shift
      shift *= 128
    } while ((b & 128) !== 0 && i < bytes.length)
    return v
  }
  while (i < bytes.length) {
    const count = readLeb()
    const kind = r.palette[readLeb()]
    if (at + count > expectedLen || kind === undefined) {
      throw new Error(`decodeRuns bounds exceeded at ${at}+${count} (expected ${expectedLen})`)
    }
    out.fill(kind, at, at + count)
    at += count
  }
  if (at !== expectedLen) {
    throw new Error(`decodeRuns decoded ${at} cells, expected ${expectedLen}`)
  }
  return out
}

const matOf = (k) => k & 15
const colOf = (k) => (k >> 8) & 255
const darkRubber = (k) => matOf(k) === MAT_ROOFING && colOf(k) >= 13 && colOf(k) <= 15
/**
 * The cells a mesh car's looks fill its tyres with (#584): near-black rubber (the drawn tyre's, page/wheels.ts, is
 * 0.010-0.013 linear; grey 14 is 0.009), and the rim's colour from its drawn wheels (`WheelLook.rim`, sRGB 0-1) as
 * metal, or as plaster when its finish is painted (`rimFinish[0]` 0), over the inner `size` of the radius. Never the
 * paint's kind, which every variant repaints, nor steel grey 5 (1292), the bake's uncoloured placeholder (sf/chassis.mjs):
 * a silver rim that lands on it takes the next grey.
 */
export function tyreKindsOf(wheels, paintKind) {
  const tyre = MAT_ROOFING | (14 << 8)
  const mat = (wheels?.rimFinish?.[0] ?? 0.78) > 0 ? MAT_STEEL : MAT_PLASTER
  let col = matchPaletteColour((wheels?.rim ?? [0.76, 0.77, 0.8]).map((c) => c * 255))
  if ((mat | (col << 8)) === PLACEHOLDER_STEEL) col++
  let rim = mat | (col << 8)
  if (rim === paintKind) rim = MAT_PLASTER | (col << 8)
  return { tyre, rim, rimShare: wheels?.size ?? 0.72 }
}
/** Steel grey 5: the bake's uncoloured placeholder, which no look may hold (test/hero-mesh.mjs). */
const PLACEHOLDER_STEEL = MAT_STEEL | (5 << 8)
const rolesOf = (pal, isPaint) => pal.map((k) => !k ? '' : matOf(k) === MAT_GLASS ? 'glass' : matOf(k) === MAT_LAMP ? 'lamp' : isPaint(k) ? 'paint' : darkRubber(k) ? 'tyre' : 'trim')
const repaint = (pal, isPaint, name, shift = 0) => pal.map((k) => (k && isPaint(k) ? matOf(k) | (paintColour(name, Math.max(0, Math.min(14, lightOf(k) + (paintBase(name) === 'black' ? 0 : shift)))) << 8) : k))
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
    // Never rise into the driver's forward road sightline OR jut forward as a flat shelf over the engine bay.
    const cowlTopY = Math.min(wsBaseY + 1, Math.max(wsBaseY - 1, hoodTopY - 1))
    const midZ = d >> 1
    const centerHalfZ = Math.max(4, Math.round(d * 0.11))
    const backCenter = Math.max(3, Math.round(w * 0.038))
    const backWing = Math.max(5, Math.round(w * 0.074))
    const minWheelClearX = Math.floor(w * 0.65)
    const x1 = Math.min(w - 3, wsFootX + 1)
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
          } else if (y < cowlTopY && x >= Math.max(minWheelClearX, wsFootX - backWing) && x <= wsFootX + 1 && (out[i] & 15) === MAT_GLASS) {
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

/**
 * The driver's eye keeps at least this far (metres) behind the windscreen's foot at the car's middle, or is moved
 * back to `EYE_FOOT_TARGET` (#584). 0.70 sits just under the least roomy car that was kept and looks right (the
 * patrol's 0.72 m; the Richter's 0.86 and the Steiner's 0.83 stand further), so only a car seated nearer than any of
 * them moves: the Adler V8 GT's 54%-of-length seat put its eye 0.42 m from its foot, the wheel 0.17 m from the eye and
 * the dash 0.34 m (`dashStation`). 0.80 m is the median of those three, rounded.
 */
export const EYE_FOOT_MIN = 0.70
export const EYE_FOOT_TARGET = 0.80
/** The least a seat check (`assertEyeBehindWindscreen`) allows, in metres: the dash and wheel fit before the eye with room. */
export const EYE_FOOT_FLOOR = 0.60
/** Head room (m) the roof keeps over the eye, and the margin (m) the eye keeps ahead of where it ends going back. */
const ROOF_HEADROOM = 0.20, ROOF_REAR_MARGIN = 0.15

/**
 * Where the driver and passenger sit and where the driver's eye is, in 10 cm body cells, read from the shell (the
 * `{ palette: kinds }` outside look, `w x h x d` cells at `per` to a body cell). The seat stands at 54% of the car's
 * length (the eye 4 cm behind it) unless that puts the eye nearer than `EYE_FOOT_MIN` to the windscreen's foot at the
 * middle (`eyeToWindscreenFoot`): then the eye is put `EYE_FOOT_TARGET` behind the foot, no further back than 15 cm
 * ahead of where the roof falls to less than 20 cm over it (`limitedBy: 'roof'`). The seats and the dash, wheel and
 * pedals that follow them move with the eye. `windscreen.before` and `.distance` are the eye's distance to the foot
 * (metres, null where no foot is read) with the 54% seat and as placed.
 */
export function computeCabinSeatsAndEye(kinds, [w, h, d], per) {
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
  // Place driver seat & eye high and centered behind the steering wheel (`~40%` half-span) so the left A-pillar
  // and wing mirror hug only the far-left edge while keeping the dash & center CarPlay clear.
  const latOff = Math.max(2.75, Math.min(3.02, cabHalfSpan * 0.40))
  const seatX = +(bodyW * 0.54).toFixed(2)
  const eyeY = +(roofBodyY - 2.95).toFixed(3)
  const seatY = +(Math.max(2.6, eyeY - 7.3)).toFixed(2)
  const leftZ = +(midBodyZ - latOff).toFixed(2)
  const rightZ = +(midBodyZ + latOff).toFixed(2)
  const eye54 = +(seatX - 0.40).toFixed(3)
  const eyeZ = +(leftZ + 0.10).toFixed(3)
  const outside = { low: [0, 0, 0], size: [w, h, d], per, cells: kinds }
  const before = eyeToWindscreenFoot([eye54, eyeY, eyeZ], outside)
  let eyeX = eye54, limitedBy = null
  if (before !== null && before < EYE_FOOT_MIN) {
    const footX = eye54 + before * 10
    const want = footX - EYE_FOOT_TARGET * 10
    // The roof over the eye: the run of columns (at the car's middle) whose top stands at least `ROOF_HEADROOM` over
    // the eye, the one holding the wanted place, or the nearest one within half a metre. The eye stays in it and
    // `ROOF_REAR_MARGIN` ahead of its rear end (where the rear window or boot drops under the head).
    const roofTop = (x) => { for (let y = h - 1; y >= 0; y--) if (kinds[(y * d + midZ) * w + x]) return y; return -1 }
    const needY = (eyeY + ROOF_HEADROOM * 10) * per
    const ok = (x) => x >= 0 && x < w && roofTop(x) >= needY
    let at = Math.max(0, Math.min(w - 1, Math.round(want * per)))
    for (let step = 1; !ok(at) && step <= 5 * per; step++) {
      if (ok(at - step)) at -= step
      else if (ok(at + step)) at += step
    }
    let placed = want
    if (ok(at)) {
      let lo = at, hi = at
      while (ok(lo - 1)) lo--
      while (ok(hi + 1)) hi++
      placed = Math.min(Math.max(want, lo / per + ROOF_REAR_MARGIN * 10), (hi + 1) / per)
    }
    eyeX = +Math.min(eye54, placed).toFixed(3)
    limitedBy = Math.abs(placed - want) > 1e-6 ? 'roof' : 'foot'
  }
  const seatXPlaced = +(eyeX + 0.40).toFixed(2)
  const eye = [eyeX, eyeY, eyeZ]
  return {
    seats: [[seatXPlaced, seatY, leftZ], [seatXPlaced, seatY, rightZ]],
    eye,
    windscreen: { before, distance: eyeToWindscreenFoot(eye, outside), moved: +(eye54 - eyeX).toFixed(3), limitedBy },
  }
}

/**
 * Throws when a finished record's driver eye stands nearer than `EYE_FOOT_FLOOR` to the windscreen's foot at the car's
 * middle (the Adler's 0.42 m at the 54% seat). Reads the record's own finest outside look and eye, the same way the
 * page (`dashStation`) and the cabin do, so it covers a full bake, a hero-only bake that reuses an older cabin and a
 * car remade by `cars.mjs`. A car with no foot to read (`eyeToWindscreenFoot` null: the Polygon's glass roof, a hood
 * pane at the end of the search) passes.
 */
export function assertEyeBehindWindscreen(record, id) {
  if (!Array.isArray(record?.eye)) return null
  const look = (record?.looks ?? []).find((l) => l?.per === 4 && Array.isArray(l.low) && Math.abs(l.low[0]) < 0.5)
  const grid = look
    ? { low: look.low, size: look.size, per: look.per, cells: decodeRuns(look, look.size[0] * look.size[1] * look.size[2]) }
    : record?.body?.runs && Array.isArray(record?.size) && record.size.length === 3
      ? { low: [0, 0, 0], size: record.size, per: 1, cells: decodeRuns(record.body, record.size[0] * record.size[1] * record.size[2]) }
      : null
  if (!grid) return null
  const distance = eyeToWindscreenFoot(record.eye, grid)
  if (distance !== null && distance < EYE_FOOT_FLOOR) {
    throw new Error(`"${id}" seats its driver ${distance.toFixed(2)} m behind its windscreen's foot (at least ${EYE_FOOT_FLOOR} m): the wheel and dash have no room before the eye. Rebake it in full (the seat is placed from the windscreen, computeCabinSeatsAndEye), not hero-only.`)
  }
  return distance
}


// ── Stage-1 geometry + 5-view raster disk cache & per-texel provenance (#630) ──

function writeAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, filePath)
}

/**
 * Stage 1 of GLB baking (GLB parse, Wasm watertight voxel/smooth bake, and 5-view orthographic rasterization),
 * cached on disk by content hash + geometry parameters (`VWBK` binary) so Stage-2 material/mask/cabin edits
 * skip GLB decoding and Wasm mesh baking in ~20 ms.
 */
function readHeroGeomCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return null
  try {
    const buf = readFileSync(cachePath)
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'VWH1') return null
    const hdrLen = buf.readUInt32LE(4)
    if (8 + hdrLen > buf.length) return null
    const hdr = JSON.parse(buf.toString('utf8', 8, 8 + hdrLen))
    if (hdr.version !== BAKE_CACHE_VERSION) return null
    let at = 8 + hdrLen
    const pvBytes = hdr.posedVertsLen * 4
    const naBytes = hdr.normalAxesLen * 4
    if (at + pvBytes + naBytes > buf.length) return null
    const posedVerts = new Float32Array(hdr.posedVertsLen)
    Buffer.from(posedVerts.buffer).set(buf.subarray(at, at + pvBytes))
    at += pvBytes
    const normalAxes = new Float32Array(hdr.normalAxesLen)
    Buffer.from(normalAxes.buffer).set(buf.subarray(at, at + naBytes))
    return { size: hdr.size, metrics: hdr.metrics, posedVerts, normalAxes }
  } catch {
    return null
  }
}

function writeHeroGeomCache(cachePath, baked) {
  if (!cachePath || !baked?.posedVerts || !baked?.normalAxes) return
  const hdrObj = {
    version: BAKE_CACHE_VERSION,
    size: baked.size,
    metrics: baked.metrics,
    posedVertsLen: baked.posedVerts.length,
    normalAxesLen: baked.normalAxes.length,
  }
  const hdrBuf = Buffer.from(JSON.stringify(hdrObj), 'utf8')
  const head = Buffer.alloc(8)
  head.write('VWH1', 0, 4, 'ascii')
  head.writeUInt32LE(hdrBuf.length, 4)
  const parts = [
    head,
    hdrBuf,
    Buffer.from(baked.posedVerts.buffer, baked.posedVerts.byteOffset, baked.posedVerts.byteLength),
    Buffer.from(baked.normalAxes.buffer, baked.normalAxes.byteOffset, baked.normalAxes.byteLength),
  ]
  try { writeAtomic(cachePath, Buffer.concat(parts)) } catch { /* best-effort cache */ }
}

/**
 * A record with a hero bake's modular outputs: live-screen anchors (`heroCockpit`) and the hero rim centre on
 * `motor.wheels.rimMesh`. Without a pack both are removed, so a rebake never keeps a stale rim or anchor.
 */
function withHeroModules(record, hero) {
  const { heroCockpit: _cockpit, ...rest } = record
  const wheels = rest.motor?.wheels ? { ...rest.motor.wheels } : null
  if (wheels) delete wheels.rimMesh
  if (wheels && hero.rimMesh) wheels.rimMesh = hero.rimMesh
  return {
    ...rest,
    ...(rest.motor ? { motor: { ...rest.motor, ...(wheels ? { wheels } : {}) } } : {}),
    ...(hero.heroCockpit ? { heroCockpit: hero.heroCockpit } : {}),
  }
}

/**
 * The coarse far exterior (`heroLod1`, #584) beside a fresh LOD0: its charts ride the record and `writeBakedCar`
 * publishes its sidecar descriptor. Any earlier `heroLod1` is dropped, so a stale one never sits beside a new LOD0.
 */
/**
 * The cut spec's livery (`heroLivery`) and the registry's lamp signature (`heroLamps`) on a fresh hero bake; a car
 * without one drops any older one.
 */
function withHeroLivery(record, hero) {
  const { heroLivery: _old, heroLamps: _oldLamps, ...rest } = record
  return { ...rest, ...(hero.heroLivery ? { heroLivery: hero.heroLivery } : {}), ...(hero.heroLamps ? { heroLamps: hero.heroLamps } : {}) }
}

function withHeroLod1(record, hero) {
  const { heroLod1: _descriptor, heroLod1Charts: _charts, heroSurfaceMask: _mask, ...rest } = record
  return hero.heroLod1Bytes ? { ...rest, heroLod1Charts: hero.heroLod1Charts } : rest
}

/**
 * Puts the ground `groundBelow.mm` under a body with no tyres (#961): one vertex no triangle uses, in the middle of the
 * body's plan, that far below its lowest point (glTF's +y up; the car `groundBelow.lengthMm` long along its longer
 * level axis). The pose takes its bounds over every vertex, so the body is posed that far over the box's floor and
 * the tyres a wheel manifest gives stand on row 0, as a source's own tyres do; it makes no cell. `bakeGlbToCar`
 * checks where the body landed.
 */
function withGroundPoint(glb, { mm, lengthMm }) {
  const v = glb.verts, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < v.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], v[i + k]); hi[k] = Math.max(hi[k], v[i + k]) }
  const units = mm * Math.max(hi[0] - lo[0], hi[2] - lo[2]) / lengthMm
  const verts = new Float32Array(v.length + 3)
  verts.set(v)
  verts.set([(lo[0] + hi[0]) / 2, lo[1] - units, (lo[2] + hi[2]) / 2], v.length)
  const uvs = new Float32Array(glb.uvs.length + 2)
  uvs.set(glb.uvs)
  glb.verts = verts
  glb.uvs = uvs
}

/**
 * A wheel manifest's wheels in a baked body's cells (#961), after checking the body landed where the pose was asked to
 * put it: its lowest cell `manifestFloorMm` over the box's floor, and its front at +x as the manifest's is.
 */
function manifestCells(manifest, baked, { long, pad }) {
  const [w, h, d] = baked.size
  const lift = manifestFloorMm(manifest) / (manifest.lengthMm / long)
  let low = -1
  for (let y = 0; y < h && low < 0; y++) for (let i = y * w * d; i < (y + 1) * w * d; i++) if (baked.cells[i]) { low = y; break }
  if (low < 0 || Math.abs(low - Math.floor(lift)) > 1) {
    throw new Error(`wheel manifest: the body's lowest cell is row ${low}, not ${Math.floor(lift)} (${manifestFloorMm(manifest).toFixed(1)} mm over the ground): is the GLB +y up?`)
  }
  if (baked.metrics && baked.metrics.frontWasPlus === false) {
    throw new Error('wheel manifest: the bake turned the body round (its front was -x), but the manifest has its front at +x')
  }
  return { ...manifestWheelCells(manifest, { long, pad, lift, depth: d }), lift }
}

export function bakeGlbGeometryStage(opts) {
  const {
    glbPath,
    long = 184,
    pad = 2,
    fitTall = 0,
    fitWide = 0,
    flipFront = false,
    symmetrize = true,
    bilateralIters = 3,
    creaseCos = 0.72,
    needViews = true,
    heroOnly = false,
    cache = true,
    cacheDir = join(homedir(), '.village', 'engine', 'bake-cache'),
    groundBelow = null,
  } = opts
  const s0 = performance.now()
  const glbBytes = readFileSync(glbPath)
  const recipe = opts.hero ? reviewedHeroRecipe(opts.id, glbBytes, { long, pad, fitTall, fitWide, flipFront, symmetrize, bilateralIters, creaseCos }) : null
  // Hero posed-GLB geometry depends ONLY on GLB bytes + pose parameters (NOT masks / hero-atlas / hero-cabin / hero-qem),
  // so hero-only repacks reuse Stage-1 posed vertices even after mask or hero pipeline edits.
  const heroGeomHash = recipe ? createHash('sha256')
    .update(`VWH1:${BAKE_CACHE_VERSION}:`)
    .update(glbBytes)
    .update(JSON.stringify({ long, pad, fitTall, fitWide, flipFront, symmetrize, bilateralIters, creaseCos, largestComponentOnly: true }))
    .digest('hex') : ''
  const heroGeomCachePath = cache && recipe ? join(resolve(cacheDir), `${heroGeomHash}.vwhero1.bin`) : ''

  if (recipe) {
    // Reviewed hero mesh cars never build a 2.5 cm fine voxel skin or 5-view detail raster (#1213):
    // pose the largest GLB component in Rust/Wasm (`wasmBakePose`) and derive the 10 cm coarse core
    // directly from the same reduced exterior mesh the player sees.
    const glb = readGlb(glbBytes, { hero: true })
    let baked = readHeroGeomCache(heroGeomCachePath)
    let cacheHit = Boolean(baked)
    if (!baked) {
      baked = wasmBakePose(glb.verts, glb.indices, {
        long,
        pad,
        fitTall,
        fitWide,
        flipFront,
        largestComponentOnly: true,
      })
      if (!baked) throw new Error(describeCoreFailure(`wasmBakePose on ${glbPath}`))
      writeHeroGeomCache(heroGeomCachePath, baked)
      cacheHit = false
    }
    const source = selectHeroBody(glb, baked, recipe)
    return {
      baked,
      views: null,
      hasMR: !!glb.mrTex,
      hasBaseTex: !!glb.baseTex,
      cacheHit,
      hero: { source, glb, recipe },
      cacheKey: heroGeomHash,
      stage1Ms: +(performance.now() - s0).toFixed(0),
    }
  }

  const hash = createHash('sha256')
    .update(`VWBK:${BAKE_CACHE_VERSION}:`)
    .update(glbBytes)
    .update(JSON.stringify({ long, pad, fitTall, fitWide, flipFront, symmetrize, bilateralIters, creaseCos, T, needViews, ...(groundBelow ? { groundBelow } : {}) }))
    .update(recipe?.cacheKey ?? '')
    .digest('hex')
  const cachePath = cache && !recipe ? join(resolve(cacheDir), `${hash}.vwbake.bin`) : ''

  if (cachePath && existsSync(cachePath)) {
    try {
      const buf = readFileSync(cachePath)
      if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'VWBK') {
        const hdrLen = buf.readUInt32LE(4)
        if (8 + hdrLen <= buf.length) {
          const hdr = JSON.parse(buf.toString('utf8', 8, 8 + hdrLen))
          if (hdr.version === BAKE_CACHE_VERSION) {
            let at = 8 + hdrLen
            const cells = new Uint16Array(hdr.cellsLen)
            Buffer.from(cells.buffer).set(buf.subarray(at, at + hdr.cellsLen * 2))
            at += hdr.cellsLen * 2
            const surface = new Uint32Array(hdr.surfaceLen)
            Buffer.from(surface.buffer).set(buf.subarray(at, at + hdr.surfaceLen * 4))
            at += hdr.surfaceLen * 4
            let views = null
            if (hdr.dims?.length === 5) {
              const rgba = Uint8Array.from(buf.subarray(at, at + hdr.rgbaLen)); at += hdr.rgbaLen
              const mr = Uint8Array.from(buf.subarray(at, at + hdr.mrLen)); at += hdr.mrLen
              const norm = Uint8Array.from(buf.subarray(at, at + hdr.normLen)); at += hdr.normLen
              views = { dims: hdr.dims, rgba, mr, norm }
            }
            return {
              baked: { size: hdr.size, metrics: hdr.metrics, cells, surface },
              views,
              hasMR: !!hdr.hasMR,
              hasBaseTex: !!hdr.hasBaseTex,
              cacheHit: true,
              cacheKey: hash,
              stage1Ms: +(performance.now() - s0).toFixed(0),
            }
          }
        }
      }
    } catch { /* fall through to cold compute */ }
  }

  const glb = readGlb(glbBytes, { hero: Boolean(recipe) })
  if (groundBelow && !recipe) withGroundPoint(glb, groundBelow)
  const baked = wasmBakeMesh(glb.verts, glb.indices, {
    long,
    pad,
    fitTall,
    fitWide,
    flipFront,
    symmetrize,
    bilateralIters,
    creaseCos,
    largestComponentOnly: Boolean(recipe),
  })
  if (!baked) throw new Error(describeCoreFailure(`wasmBakeMesh on ${glbPath}`))
  if (recipe && heroGeomCachePath) writeHeroGeomCache(heroGeomCachePath, baked)

  const source = recipe ? selectHeroBody(glb, baked, recipe) : null
  if (source) {
    const core = getFineCore()
    const ptr = core.bake_indices_room(source.indices.length)
    new Uint32Array(core.memory.buffer, ptr, source.indices.length).set(source.indices)
  }

  const hasBaseTex = !!glb.baseTex
  const hasMR = !!glb.mrTex
  let views = null
  if ((needViews || recipe) && glb.baseTex) {
    views = wasmBakeRasterViews(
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
  }

  if (cachePath) {
    const hdrObj = {
      version: BAKE_CACHE_VERSION,
      size: baked.size,
      metrics: baked.metrics,
      hasMR,
      hasBaseTex,
      cellsLen: baked.cells.length,
      surfaceLen: baked.surface.length,
      dims: views ? views.dims : null,
      rgbaLen: views ? views.rgba.byteLength : 0,
      mrLen: views ? views.mr.byteLength : 0,
      normLen: views ? views.norm.byteLength : 0,
    }
    const hdrBuf = Buffer.from(JSON.stringify(hdrObj), 'utf8')
    const head = Buffer.alloc(8)
    head.write('VWBK', 0, 4, 'ascii')
    head.writeUInt32LE(hdrBuf.length, 4)
    const parts = [
      head,
      hdrBuf,
      Buffer.from(baked.cells.buffer, baked.cells.byteOffset, baked.cells.byteLength),
      Buffer.from(baked.surface.buffer, baked.surface.byteOffset, baked.surface.byteLength),
    ]
    if (views) {
      parts.push(
        Buffer.from(views.rgba.buffer, views.rgba.byteOffset, views.rgba.byteLength),
        Buffer.from(views.mr.buffer, views.mr.byteOffset, views.mr.byteLength),
        Buffer.from(views.norm.buffer, views.norm.byteOffset, views.norm.byteLength),
      )
    }
    try { writeAtomic(cachePath, Buffer.concat(parts)) } catch { /* cache write is best-effort */ }
  }

  return {
    baked,
    views,
    hasMR,
    hasBaseTex,
    cacheHit: false,
    ...(source ? { hero: { source, glb, recipe } } : {}),
    cacheKey: hash,
    stage1Ms: +(performance.now() - s0).toFixed(0),
  }
}

/** Writes compact `<basePath>.prov.json` + `<basePath>.prov.bin` provenance sidecar (10 bytes/texel + 1 byte/voxel). */
export function writeProvenance(basePath, prov) {
  const stem = resolve(basePath).replace(/\.(json|prov\.json|prov\.bin)$/, '')
  const viewMeta = {}
  const chunks = []
  let offset = 0
  for (const name of VIEW_NAMES) {
    const v = prov.views?.[name]
    if (!v) continue
    const n = v.W * v.H
    const rgbaBuf = Buffer.from(v.rgba.buffer, v.rgba.byteOffset, n * 4)
    const mrBuf = v.mr?.byteLength >= n * 4 ? Buffer.from(v.mr.buffer, v.mr.byteOffset, n * 4) : Buffer.alloc(n * 4)
    const clsBuf = Buffer.from(v.cls.buffer, v.cls.byteOffset, n)
    const ruleBuf = Buffer.from(v.ruleId.buffer, v.ruleId.byteOffset, n)
    chunks.push(rgbaBuf, mrBuf, clsBuf, ruleBuf)
    viewMeta[name] = { W: v.W, H: v.H, offset, len: n }
    offset += n * 10
  }
  let voxelRulesMeta = null
  if (prov.voxelRule && prov.voxelRule.length > 0) {
    const nVox = prov.voxelRule.length
    chunks.push(Buffer.from(prov.voxelRule.buffer, prov.voxelRule.byteOffset, nVox))
    voxelRulesMeta = { offset, len: nVox, size: prov.size }
    offset += nVox
  }
  const meta = {
    version: voxelRulesMeta ? 2 : 1,
    id: prov.id,
    size: prov.size,
    per: prov.per ?? 4,
    hasMR: !!prov.hasMR,
    paintRgb: prov.paintRgb,
    paintRough: prov.paintRough,
    paintMetal: prov.paintMetal,
    ruleNames: prov.ruleNames ?? RULE_NAMES,
    voxelRuleNames: prov.voxelRuleNames ?? VOXEL_RULE_NAMES,
    ...(voxelRulesMeta ? { voxelRules: voxelRulesMeta } : {}),
    views: viewMeta,
  }
  writeAtomic(`${stem}.prov.json`, JSON.stringify(meta, null, 1))
  writeAtomic(`${stem}.prov.bin`, Buffer.concat(chunks))
  return { jsonPath: `${stem}.prov.json`, binPath: `${stem}.prov.bin` }
}

/** Reads `<basePath>.prov.json` + `<basePath>.prov.bin` into typed per-view and per-voxel views. */
export function readProvenance(basePath) {
  const stem = resolve(basePath).replace(/\.(json|prov\.json|prov\.bin)$/, '')
  const jsonPath = `${stem}.prov.json`
  const binPath = `${stem}.prov.bin`
  if (!existsSync(jsonPath) || !existsSync(binPath)) return null
  const meta = JSON.parse(readFileSync(jsonPath, 'utf8'))
  const bin = readFileSync(binPath)
  const views = {}
  for (const [name, info] of Object.entries(meta.views ?? {})) {
    const n = info.len
    let at = info.offset
    const rgba = Uint8Array.from(bin.subarray(at, at + n * 4)); at += n * 4
    const mr = Uint8Array.from(bin.subarray(at, at + n * 4)); at += n * 4
    const cls = Uint8Array.from(bin.subarray(at, at + n)); at += n
    const ruleId = Uint8Array.from(bin.subarray(at, at + n))
    views[name] = { W: info.W, H: info.H, rgba, mr, cls, ruleId }
  }
  let voxelRule = null
  if (meta.voxelRules && meta.voxelRules.len > 0) {
    const vr = meta.voxelRules
    voxelRule = Uint8Array.from(bin.subarray(vr.offset, vr.offset + vr.len))
  }
  return { ...meta, views, ...(voxelRule ? { voxelRule } : {}) }
}

// ── Main GLB-to-library-car pipeline ──

export function bakeGlbToCar(opts) {
  const {
    glbPath = opts.glb,
    id,
    name = id,
    kind = 'car',
    long = opts.targetLen ?? 184,
    pad = 2,
    fitTall = 0,
    fitWide = 0,
    flipFront = false,
    symmetrize = true,
    bilateralIters = 3,
    creaseCos = 0.72,
    sheetPath = '',
    matsPath = '',
    cabin = opts.style ?? 'saloon',
    wheels = WHEEL_PRESETS[cabin] ?? WHEEL_PRESETS.saloon,
    colours = ['white', 'black', 'red', 'navy', 'silver'],
    badges = true,
    brand = brandForCar(id),
    preferSheet = false,
    tail,
    panoramicRoof = true,
    cache = opts.useCache ?? true,
    cacheDir = join(homedir(), '.village', 'engine', 'bake-cache'),
    maskDir = '',
    semanticMasks = null,
    exportMasksDir = '',
    provenance: wantProvenance = false,
    heroOnly = false,
    outDir = '',
    existingJsonPath = '',
    existingRecord = null,
    wheelManifest = null,
  } = opts

  const t0 = performance.now()
  // Wheels from a manifest (#961, sf/wheel-manifest.mjs): a body with empty wells and no tyres, posed over the ground.
  const manifest = wheelManifest
    ? readWheelManifest(typeof wheelManifest === 'string' ? JSON.parse(readFileSync(wheelManifest, 'utf8')) : wheelManifest,
      typeof wheelManifest === 'string' ? wheelManifest : 'wheel manifest')
    : null
  if (manifest && opts.hero) throw new Error('a wheel manifest is for a body with no wheels; a reviewed hero has its own')
  if (manifest && (fitTall || fitWide)) throw new Error('a wheel manifest is in the car\'s own millimetres: bake it without fitTall/fitWide (--tall/--wide)')
  if (heroOnly && opts.hero) {
    let prev = existingRecord
    if (!prev) {
      const candPath = existingJsonPath
        ? resolve(existingJsonPath)
        : (outDir ? join(resolve(outDir), `${id}.json`) : '')
      if (candPath && existsSync(candPath)) {
        try { prev = JSON.parse(readFileSync(candPath, 'utf8')) } catch { prev = null }
      }
    }
    const hasUsableExisting = Boolean(
      prev
      && prev.body?.runs && Array.isArray(prev.body.palette) && Array.isArray(prev.size) && prev.size.length === 3
      && Array.isArray(prev.eye) && prev.eye.length === 3
      && Array.isArray(prev.seats) && prev.seats.length > 0
      && prev.motor,
    )
    if (hasUsableExisting) {
      const stage1 = bakeGlbGeometryStage({
        glbPath,
        long,
        pad,
        fitTall,
        fitWide,
        flipFront,
        symmetrize,
        bilateralIters,
        creaseCos,
        needViews: false,
        heroOnly: true,
        id,
        hero: opts.hero,
        cache,
        cacheDir,
      })
      if (stage1.hero) {
        const s2Start = performance.now()
        const hero = bakeHero(opts, {
          ...stage1.hero,
          baked: stage1.baked,
          outside: null,
          eye: null,
          seats: null,
          bodyCoarse: null,
          mechanical: null,
          modules: resolveHeroModules(id, opts.heroModulesDir),
        })
        const isPaint = (k) => k === DEFAULT_PAINT_KIND
        const body = encodeCoarseRuns(hero.bodyCoarse.kinds)
        body.roles = coarseRolesOf(body.palette, isPaint)
        const variantNames = Array.isArray(prev.variants) && prev.variants.length
          ? prev.variants.map((v) => v.name)
          : colours
        const variants = variantNames.map((c) => ({
          name: c,
          body: repaintCoarse(body.palette, isPaint, c),
          looks: [],
        }))
        const { detail: _dropDetail, mechanical: _dropMech, ...prevClean } = prev
        const record = withHeroLivery(withHeroLod1(withHeroModules({
          ...prevClean,
          size: hero.bodyCoarse.size,
          body,
          seats: hero.seats,
          eye: hero.eye,
          looks: [],
          variants,
          heroRestBox: hero.heroRestBox,
          heroCharts: hero.heroCharts,
          heroWheels: hero.heroWheels,
        }, hero), hero), hero)
        assertPageDrawsLooks(record, id)
        const coreGate = gateHeroCar({ record, hmsBytes: hero.heroBytes })
        if (!coreGate.pass) {
          throw new Error(`Hero "${id}" failed coarse-core gate: ${coreGate.why}`)
        }
        const totalMs = +(performance.now() - t0).toFixed(0)
        const stage2Ms = +(performance.now() - s2Start).toFixed(0)
        let coarseCells = 0
        for (let i = 0; i < hero.bodyCoarse.kinds.length; i++) if (hero.bodyCoarse.kinds[i]) coarseCells++
        return {
          record,
          heroBytes: hero.heroBytes,
          ...(hero.heroLod1Bytes ? { heroLod1Bytes: hero.heroLod1Bytes } : {}),
          ...(hero.heroSurfaceMaskBytes ? { heroSurfaceMaskBytes: hero.heroSurfaceMaskBytes } : {}),
          ...(hero.heroSubMeshes ? { heroSubMeshes: hero.heroSubMeshes } : {}),
          stats: {
            ms: totalMs,
            stage1Ms: stage1.stage1Ms,
            stage2Ms,
            heroOnly: true,
            coarseOnly: true,
            cacheHit: stage1.cacheHit,
            cacheKey: stage1.cacheKey,
            size: stage1.baked.size,
            bodySize: hero.bodyCoarse.size,
            coarseCells,
            metrics: stage1.baked.metrics,
            hero: hero.stats,
            coreGate: { pass: coreGate.pass, why: coreGate.why },
          },
        }
      }
    }
  }

  const extSheetReady = Boolean(sheetPath && matsPath && existsSync(sheetPath) && existsSync(matsPath))
  const stage1 = bakeGlbGeometryStage({
    glbPath,
    long,
    pad,
    fitTall,
    fitWide,
    flipFront,
    symmetrize,
    bilateralIters,
    creaseCos,
    needViews: !(extSheetReady && preferSheet),
    id, hero: opts.hero,
    cache,
    cacheDir,
    ...(manifest ? { groundBelow: { mm: manifestFloorMm(manifest), lengthMm: manifest.lengthMm } } : {}),
  })
  const baked = stage1.baked
  const s2Start = performance.now()

  // Direct coarse-core hero bake (#1213): skips 2.5 cm fine skin, 5-view detail atlas,
  // per=8/9 voxel cabin, and mechanical voxel interior. Derives the 10 cm coarse `body`
  // directly from the same reduced exterior mesh (`exteriorClean`) packed into HMS1.
  if (stage1.hero) {
    const per = 4
    const wells = stage1.hero.source.wells
    const rearW = wells[0], frontW = wells[1]
    const wheelRow = stage1.hero.source.wheels.slice(2).sort((a, b) => a.z - b.z)
    const footZLeft = +(wheelRow[0].z / per).toFixed(2)
    const footZRight = +(wheelRow[1].z / per).toFixed(2)
    const footY = +(frontW.y / per).toFixed(2)
    const footReach = +Math.max(5.5, (frontW.r + 6.5) / per).toFixed(2)
    const spec = HERO_VEHICLES[cabin]?.wheels
    const rearHubY = +(rearW.y / per).toFixed(2)
    const startOf = (axle) => (spec ? footStart(spec, axle, axle === 'rear' ? rearHubY : footY, footReach) : footY)
    const frontX = +(frontW.x / per).toFixed(2)
    const rearX = +(rearW.x / per).toFixed(2)
    const arch = HANDLING[opts.handling ?? cabin] ?? HANDLING.saloon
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
      ...(opts.handling ? { sport: arch.sport ?? 0, heavy: arch.heavy ?? 0 } : {}),
      feet: [
        { at: [frontX, startOf('front'), footZLeft], reach: footReach, steers: true, drives: false },
        { at: [frontX, startOf('front'), footZRight], reach: footReach, steers: true, drives: false },
        { at: [rearX, startOf('rear'), footZLeft], reach: footReach, steers: false, drives: true },
        { at: [rearX, startOf('rear'), footZRight], reach: footReach, steers: false, drives: true },
      ],
      wheels,
    }

    const heroModules = resolveHeroModules(id, opts.heroModulesDir)
    const hero = bakeHero(opts, {
      ...stage1.hero,
      baked,
      outside: null,
      eye: null,
      seats: null,
      bodyCoarse: null,
      mechanical: null,
      modules: heroModules,
    })
    if (hero.windscreen?.moved) {
      console.log(`seat: eye moved ${hero.windscreen.moved.toFixed(2)} cells back for the windscreen (${hero.windscreen.before.toFixed(2)} -> ${hero.windscreen.distance?.toFixed(2)} m from its foot, limited by ${hero.windscreen.limitedBy})`)
    }
    const isPaint = (k) => k === DEFAULT_PAINT_KIND
    const body = encodeCoarseRuns(hero.bodyCoarse.kinds)
    body.roles = coarseRolesOf(body.palette, isPaint)
    const variants = colours.map((c) => ({
      name: c,
      body: repaintCoarse(body.palette, isPaint, c),
      looks: [],
    }))
    let record = {
      name,
      kind,
      size: hero.bodyCoarse.size,
      body,
      motor,
      controls: 'drive',
      seats: hero.seats,
      eye: hero.eye,
      looks: [],
      variants,
      heroRestBox: hero.heroRestBox,
      heroCharts: hero.heroCharts,
      heroWheels: hero.heroWheels,
    }
    record = withHeroModules(record, hero)
    if (hero.heroLod1Bytes) record.heroLod1Charts = hero.heroLod1Charts
    if (hero.heroLivery) record.heroLivery = hero.heroLivery
    if (hero.heroLamps) record.heroLamps = hero.heroLamps

    const worn = assertPageDrawsLooks(record, id)
    const coreGate = gateHeroCar({ record, hmsBytes: hero.heroBytes })
    if (!coreGate.pass) {
      throw new Error(`Hero "${id}" failed coarse-core gate: ${coreGate.why}`)
    }
    const totalMs = +(performance.now() - t0).toFixed(0)
    const stage2Ms = +(performance.now() - s2Start).toFixed(0)
    let coarseCells = 0
    for (let i = 0; i < hero.bodyCoarse.kinds.length; i++) if (hero.bodyCoarse.kinds[i]) coarseCells++

    return {
      record,
      heroBytes: hero.heroBytes,
      ...(hero.heroLod1Bytes ? { heroLod1Bytes: hero.heroLod1Bytes } : {}),
      ...(hero.heroSurfaceMaskBytes ? { heroSurfaceMaskBytes: hero.heroSurfaceMaskBytes } : {}),
      ...(hero.heroSubMeshes ? { heroSubMeshes: hero.heroSubMeshes } : {}),
      stats: {
        ms: totalMs,
        stage1Ms: stage1.stage1Ms,
        stage2Ms,
        coarseOnly: true,
        cacheHit: stage1.cacheHit,
        cacheKey: stage1.cacheKey,
        size: baked.size,
        bodySize: hero.bodyCoarse.size,
        coarseCells,
        metrics: baked.metrics,
        surfaceCorners: 0,
        surfaceBytes: 0,
        detailBytes: 0,
        cabinCells: 0,
        cabinClipped: 0,
        worn,
        chassisCells: 0,
        hero: hero.stats,
        coreGate: { pass: coreGate.pass, why: coreGate.why },
        wells,
        detail: null,
        views: null,
      },
    }
  }

  const [w, h, d] = baked.size
  const fromManifest = manifest ? manifestCells(manifest, baked, { long, pad }) : null
  const per = 4
  const origCells = Uint16Array.from(baked.cells)
  let outsideKinds = Uint16Array.from(baked.cells)
  let outsideSurface = Uint32Array.from(baked.surface)
  let detailPng = null
  let wells = []
  let paintKind = MAT_STEEL | (8 << 8)
  let detailStats = null
  let viewStats = null
  let builtProvenance = null
  let builtClassified = null
  let voxelRule = new Uint8Array(w * h * d)
  const markVoxelDiff = (prevKinds, nextKinds, ruleName) => {
    const rid = VOXEL_RULE_ID[ruleName] ?? 0
    for (let i = 0; i < nextKinds.length; i++) {
      if (nextKinds[i] !== prevKinds[i]) {
        const fairBits = voxelRule[i] & (VOXEL_FAIR_GLASS_BIT | VOXEL_FAIR_CABIN_BIT)
        voxelRule[i] = nextKinds[i] ? (rid | fairBits) : 0
      }
    }
  }

  const useModeA = !stage1.hero && extSheetReady && (preferSheet || !stage1.hasBaseTex)
  if (fromManifest && (useModeA || !stage1.views)) throw new Error('a wheel manifest needs a GLB with its own base-colour texture (no sheet)')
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
  } else if (stage1.views) {
    // Mode B: Pure GLB textured bake (zero external sheets, Stage-1 views already cached!).
    const hasMR = stage1.hasMR
    const views = stage1.views
    const built = buildDetailFromGlbViews({
      kinds: outsideKinds,
      size: baked.size,
      views,
      hasMR,
      panoramicRoof,
      badges,
      brand,
      semanticMasks: semanticMasks ?? (maskDir || null),
      preparedWells: stage1.hero?.source.wells ?? fromManifest?.wells,
    })
    outsideKinds = built.kinds
    if (built.voxelRule) voxelRule = built.voxelRule
    wells = built.wells
    paintKind = built.paintKind
    detailStats = built.counts
    viewStats = built.views
    builtClassified = built.views
    if (wantProvenance || exportMasksDir) {
      builtProvenance = {
        version: 2,
        id,
        size: baked.size,
        per,
        hasMR: built.hasMR,
        paintRgb: built.paintRgb,
        paintRough: built.paintRough,
        paintMetal: built.paintMetal,
        ruleNames: RULE_NAMES,
        voxelRuleNames: VOXEL_RULE_NAMES,
        voxelRule,
        views: built.views,
      }
    }
    // (The arch gaps cut above keep their baked surface words: the GLB's own arch is open there, so its true surface
    // is the fender lip's, and dropping the words drew the lip as a stair of bare cells. The call that once meant to
    // drop them passed the wrong arguments to page/wheels.ts filterCarvedSurface and dropped nothing.)
    // Hollow shell behind 2-cell skin, clear opaque backing behind sloped glass, and seal any micro-pockets.
    const hollow = hollowShell(outsideKinds, baked.size)
    markVoxelDiff(outsideKinds, hollow.kinds, 'hollow-shell')
    outsideKinds = hollow.kinds
    const cleared = clearGlassBacking(outsideKinds, baked.size, (k) => k === paintKind)
    for (let i = 0; i < cleared.length; i++) {
      if (cleared[i] !== outsideKinds[i]) {
        const fairBits = voxelRule[i] & (VOXEL_FAIR_GLASS_BIT | VOXEL_FAIR_CABIN_BIT)
        if (!cleared[i]) voxelRule[i] = 0
        else if ((cleared[i] & 15) === MAT_GLASS) voxelRule[i] = ((outsideKinds[i] & 15) === MAT_GLASS ? VOXEL_RULE_ID['glass-tint-band'] : VOXEL_RULE_ID['glass-leak-seal']) | fairBits
        else if ((cleared[i] & 15) === MAT_ROOFING) voxelRule[i] = VOXEL_RULE_ID['cowl-firewall'] | fairBits
        else voxelRule[i] = VOXEL_RULE_ID['glass-backing-clear'] | fairBits
      }
    }
    outsideKinds = cleared
    const pockets = fillPockets(outsideKinds, baked.size)
    markVoxelDiff(outsideKinds, pockets.kinds, 'fill-pockets')
    outsideKinds = pockets.kinds
    // Re-tag strictly interior cabin-facing shell cells (A-pillars, roof header/rails) to dark matte lining and
    // give their unsmoothed corners smooth normals + vertex offsets so driver seat views never see chunky cubes.
    {
      const extAir = outsideAir(outsideKinds, baked.size)
      const LINING_KIND = MAT_ROOFING | (14 << 8)
      const strideY = w * d
      const hasExtAir26 = (x, y, z) => {
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) return true
          for (let dz = -1; dz <= 1; dz++) {
            const zz = z + dz; if (zz < 0 || zz >= d) return true
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx; if (xx < 0 || xx >= w) return true
              if (extAir[yy * strideY + zz * w + xx]) return true
            }
          }
        }
        return false
      }
      const touchesIntAir6 = (x, y, z) => {
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
          const xx = x + dx, yy = y + dy, zz = z + dz
          if (xx < 0 || yy < 0 || zz < 0 || xx >= w || yy >= h || zz >= d) continue
          const j = yy * strideY + zz * w + xx
          if (!outsideKinds[j] && !extAir[j]) return true
        }
        return false
      }
      for (let y = Math.floor(h * 0.38); y < h; y++) for (let z = 0; z < d; z++) for (let x = Math.floor(w * 0.16); x <= Math.ceil(w * 0.78); x++) {
        const i = y * strideY + z * w + x, k = outsideKinds[i]
        if (!k || (k & 15) === MAT_GLASS || (k & 15) === MAT_LAMP) continue
        if (!hasExtAir26(x, y, z) && touchesIntAir6(x, y, z)) {
          outsideKinds[i] = LINING_KIND
          voxelRule[i] = VOXEL_RULE_ID['cabin-shell'] | (voxelRule[i] & (VOXEL_FAIR_GLASS_BIT | VOXEL_FAIR_CABIN_BIT))
        }
      }
      // Line strictly interior cowl cells right below the lowest windscreen glass cells so zero hood paint bleeds above the dash.
      for (let z = 1; z < d - 1; z++) {
        let minGx = w, minGy = h
        for (let y = Math.floor(h * 0.42); y < h; y++) {
          for (let x = Math.floor(w * 0.52); x < Math.floor(w * 0.80); x++) {
            if ((outsideKinds[y * strideY + z * w + x] & 15) === MAT_GLASS && y < minGy) { minGy = y; minGx = x }
          }
        }
        if (minGy < h) {
          for (let dy = -2; dy <= 0; dy++) for (let dx = -2; dx <= 2; dx++) {
            const yy = minGy + dy, xx = minGx + dx
            if (yy < 0 || xx < 0 || yy >= h || xx >= w) continue
            const i = yy * strideY + z * w + xx, k = outsideKinds[i]
            if (k && (k & 15) !== MAT_GLASS && (k & 15) !== MAT_LAMP && !hasExtAir26(xx, yy, z)) {
              outsideKinds[i] = LINING_KIND
              voxelRule[i] = VOXEL_RULE_ID['cabin-cowl-lining'] | (voxelRule[i] & (VOXEL_FAIR_GLASS_BIT | VOXEL_FAIR_CABIN_BIT))
            }
          }
        }
      }
      const surfMap = new Map()
      for (let i = 0; i + 1 < outsideSurface.length; i += 2) surfMap.set(outsideSurface[i], outsideSurface[i + 1])
      const cw = w + 1, cd = d + 1
      const unfoldWord = (word) => {
        let ux = ((word & 1023) / 1022) * 2 - 1
        let uy = (((word >> 10) & 1023) / 1022) * 2 - 1
        let uz = 1 - Math.abs(ux) - Math.abs(uy)
        if (uz < 0) { const ox = ux; ux = (1 - Math.abs(uy)) * (ox >= 0 ? 1 : -1); uy = (1 - Math.abs(ox)) * (uy >= 0 ? 1 : -1) }
        const l = Math.hypot(ux, uy, uz) || 1
        const mv = (((word >> 20) & 63) - 32) * (3 / 64)
        return [ux / l, uy / l, uz / l, mv]
      }
      // Smooth interior cabin A-pillar & roof-header solid corners bordering interior air (including beside MAT_GLASS),
      // then run 4 passes of Laplacian normal + offset smoothing on those interior pillar corners so the raked left
      // A-pillar reads razor-straight from the driver's seat instead of sawtooth 2.5 cm triangles (#262).
      const intCornerKeys = []
      for (let cy = Math.floor(h * 0.38); cy < h; cy++) {
        for (let cz = 1; cz < d; cz++) {
          for (let cx = Math.floor(w * 0.16); cx <= Math.ceil(w * 0.78); cx++) {
            const ci = (cy * cd + cz) * cw + cx
            if (surfMap.has(ci)) continue
            let hasOpaque = false, hasIntAir = false, hasExt = false, hasGlass = false
            for (let dy = -1; dy <= 0; dy++) for (let dz = -1; dz <= 0; dz++) for (let dx = -1; dx <= 0; dx++) {
              const j = (cy + dy) * strideY + (cz + dz) * w + (cx + dx)
              const kj = outsideKinds[j]
              if ((kj & 15) === MAT_GLASS) hasGlass = true
              else if (kj) hasOpaque = true
              if (extAir[j]) hasExt = true
              if (!kj) hasIntAir = true
            }
            if (!hasOpaque || !hasIntAir) continue
            let gx = 0, gy = 0, gz = 0, solidW = 0, totalW = 0
            for (let dy = -2; dy <= 1; dy++) {
              const yy = cy + dy; if (yy < 0 || yy >= h) continue
              const oy = dy + 0.5
              for (let dz = -2; dz <= 1; dz++) {
                const zz = cz + dz; if (zz < 0 || zz >= d) continue
                const oz = dz + 0.5
                for (let dx = -2; dx <= 1; dx++) {
                  const xx = cx + dx; if (xx < 0 || xx >= w) continue
                  const ox = dx + 0.5
                  const wt = 1 / (ox * ox + oy * oy + oz * oz + 0.4)
                  totalW += wt
                  const kj = outsideKinds[yy * strideY + zz * w + xx]
                  if (kj && (kj & 15) !== MAT_GLASS) {
                    solidW += wt
                  } else {
                    gx += ox * wt; gy += oy * wt; gz += oz * wt
                  }
                }
              }
            }
            if (gx * gx + gy * gy + gz * gz < 1e-6 || totalW <= 0) continue
            const onThinAPillar = cy >= h * 0.46 && cx >= w * 0.54 && cx <= w * 0.74
            const mvLim = hasGlass ? 0.75 : onThinAPillar ? 0.68 : 0.9
            const mv = (hasExt && !onThinAPillar) ? 0 : Math.max(-mvLim, Math.min(mvLim, (solidW / totalW - 0.5) * 1.5))
            surfMap.set(ci, packWord(gx, gy, gz, mv, 20))
            if (!hasExt || onThinAPillar) intCornerKeys.push([ci, cx, cy, cz])
          }
        }
      }
      for (let pass = 0; pass < 16; pass++) {
        const iStride = pass < 6 ? 2 : 1
        const nextInt = new Map()
        for (const [ci, cx, cy, cz] of intCornerKeys) {
          const cur = unfoldWord(surfMap.get(ci))
          let sx = cur[0] * 0.4, sy = cur[1] * 0.4, sz = cur[2] * 0.4, smv = cur[3] * 0.4, wt = 0.4
          for (const [dx0, dy0, dz0] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],[1,1,0],[-1,-1,0],[-1,1,0],[1,-1,0]]) {
            const dx = dx0 * iStride, dy = dy0 * iStride, dz = dz0 * iStride
            const nx = cx + dx, ny = cy + dy, nz = cz + dz
            if (nx < 0 || ny < 0 || nz < 0 || nx > w || ny > h || nz > d) continue
            const nw = surfMap.get((ny * cd + nz) * cw + nx)
            if (!nw) continue
            const d0 = unfoldWord(nw)
            if (cur[0] * d0[0] + cur[1] * d0[1] + cur[2] * d0[2] < 0.25) continue
            const q = dx0 === 0 || dy0 === 0 ? 1.0 : 0.72
            sx += d0[0] * q; sy += d0[1] * q; sz += d0[2] * q; smv += d0[3] * q; wt += q
          }
          nextInt.set(ci, packWord(sx, sy, sz, Math.max(-0.92, Math.min(0.92, smv / wt)), 20))
        }
        for (const [ci, word] of nextInt) surfMap.set(ci, word)
      }
      // Interpolate smooth trunk deck normals across the saloon rear emblem bump (`cy = 0.54..0.69*h`, `|cz - d/2| <= 6`).
      if (brand === 'marconi' || !badges) {
        const czL = Math.max(1, Math.round(d * 0.5) - 7)
        const czR = Math.min(d - 1, Math.round(d * 0.5) + 7)
        const cyLo = Math.round(h * 0.53), cyHi = Math.round(h * 0.70)
        const refNormal = (cx, cy, cz) => {
          const w0 = surfMap.get((cy * cd + cz) * cw + cx)
          if (!w0) return null
          const dec = unfoldWord(w0)
          return dec[0] < -0.35 ? dec : null
        }
        for (let cy = cyLo; cy <= cyHi; cy++) {
          for (let cx = 0; cx <= Math.min(w, 16); cx++) {
            const left = refNormal(cx, cy, czL)
            const right = refNormal(cx, cy, czR)
            if (!left || !right) continue
            for (let cz = czL + 1; cz < czR; cz++) {
              const ci = (cy * cd + cz) * cw + cx
              const curW = surfMap.get(ci)
              if (!curW) continue
              const t = (cz - czL) / (czR - czL)
              const nx = left[0] + (right[0] - left[0]) * t
              const ny = left[1] + (right[1] - left[1]) * t
              const nz = left[2] + (right[2] - left[2]) * t
              const mv = left[3] + (right[3] - left[3]) * t
              surfMap.set(ci, packWord(nx, ny, nz, mv, 31))
            }
          }
        }
      }
      // Backfill any exterior-air corner lacking a smooth word AND run multi-scale Class-A bilateral normal + 3D
      // surface-plane fairing across ALL exterior corners (including painted window-surround borders + smooth glass!)
      // so window borders never freeze as chewed-up 2.5 cm voxel crust and 15-35 cm AI-GLB clay waves flatten clean!
      const extCornerSet = []
      const glassCornerSet = []
      for (let cy = 0; cy <= h; cy++) {
        for (let cz = 0; cz <= d; cz++) {
          for (let cx = 0; cx <= w; cx++) {
            let hasS = false, hasE = false, hasG = false, hasNonG = false
            for (let dy = -1; dy <= 0; dy++) {
              const yy = cy + dy; if (yy < 0 || yy >= h) continue
              for (let dz = -1; dz <= 0; dz++) {
                const zz = cz + dz; if (zz < 0 || zz >= d) continue
                for (let dx = -1; dx <= 0; dx++) {
                  const xx = cx + dx; if (xx < 0 || xx >= w) continue
                  const j = (yy * d + zz) * w + xx
                  if (outsideKinds[j]) {
                    hasS = true
                    if ((outsideKinds[j] & 15) === MAT_GLASS) hasG = true
                    else hasNonG = true
                  } else if (extAir[j]) hasE = true
                }
              }
            }
            if (!hasS || !hasE) continue
            const ci = (cy * cd + cz) * cw + cx
            if (hasNonG) extCornerSet.push([ci, cx, cy, cz, hasG ? 1 : 0])
            else if (hasG) glassCornerSet.push([ci, cx, cy, cz])
            if (!surfMap.has(ci)) {
              let sx = 0, sy = 0, sz = 0, smv = 0, cnt = 0
              for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
                const nx = cx + dx, ny = cy + dy, nz = cz + dz
                if (nx < 0 || ny < 0 || nz < 0 || nx > w || ny > h || nz > d) continue
                const nw = surfMap.get((ny * cd + nz) * cw + nx)
                if (!nw) continue
                const dec = unfoldWord(nw)
                sx += dec[0]; sy += dec[1]; sz += dec[2]; smv += dec[3]; cnt++
              }
              if (cnt > 0) surfMap.set(ci, packWord(sx, sy, sz, smv / cnt, 28))
            }
          }
        }
      }
      // 42-pass multi-scale (stride-1, 2, 3, 4, 6) tight-crease-preserving Class-A bilateral normal + 3D
      // surface-plane fairing (~130 ms in dense typed arrays):
      //   - Stride-2/3/4/6 passes (minDot = 0.78, sigma = 0.042) iron out 15-35 cm low-frequency AI-GLB clay waves
      //     across doors, hood, roof, and fenders into taut Class-A sheet metal while strictly preserving sharp >38 deg
      //     body creases, shoulder lines, wheel flares, and the isolated front lower skid-plate lip.
      const totalCorners = cw * (h + 1) * cd
      const cIdx = new Int32Array(totalCorners).fill(-1)
      const allKeys = [...surfMap.keys()]
      const nAll = allKeys.length
      const cNx = new Float32Array(nAll), cNy = new Float32Array(nAll), cNz = new Float32Array(nAll)
      const cMv = new Float32Array(nAll), cOpen = new Uint8Array(nAll)
      for (let i = 0; i < nAll; i++) {
        const ci = allKeys[i], w0 = surfMap.get(ci)
        cIdx[ci] = i
        const dec = unfoldWord(w0)
        cNx[i] = dec[0]; cNy[i] = dec[1]; cNz[i] = dec[2]; cMv[i] = dec[3]
        cOpen[i] = (w0 >>> 26) & 31
      }
      const nextNx = new Float32Array(nAll), nextNy = new Float32Array(nAll), nextNz = new Float32Array(nAll), nextMv = new Float32Array(nAll)
      const NBRS = [
        [1,0,0,1],[-1,0,0,1],[0,1,0,1],[0,-1,0,1],[0,0,1,1],[0,0,-1,1],
        [1,1,0,0],[-1,1,0,0],[1,-1,0,0],[-1,-1,0,0],
        [1,0,1,0],[-1,0,1,0],[1,0,-1,0],[-1,0,-1,0],
        [0,1,1,0],[0,-1,1,0],[0,1,-1,0],[0,-1,-1,0],
      ]
      const xRearEnd = Math.round(w * 0.24), xFrontEnd = Math.round(w * 0.76), yBumperHi = Math.round(h * 0.64)
      // Stride schedule: fine (1) -> extended wide multi-scale (2..6) to iron door-handle & panel Zebra ripples -> fine (1).
      const PASS_STRIDES = [
        1, 1, 1, 1,
        2, 2, 3, 3, 4, 4, 6, 6, 4, 4, 3, 3, 2, 2,
        4, 6, 6, 6, 4, 4, 3, 3, 2, 2, 4, 6, 4, 3, 2, 2,
        1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
      ]
      for (let pass = 0; pass < PASS_STRIDES.length; pass++) {
        const stride = PASS_STRIDES[pass]
        const isWide = stride > 1
        nextNx.set(cNx); nextNy.set(cNy); nextNz.set(cNz); nextMv.set(cMv)
        for (let k = 0; k < extCornerSet.length; k++) {
          const [ci, cx, cy, cz, touchesGlass] = extCornerSet[k]
          const ii = cIdx[ci]
          if (ii < 0) continue
          if (touchesGlass && stride > 2) continue
          const curX = cNx[ii], curY = cNy[ii], curZ = cNz[ii], curMv = cMv[ii]
          // Keep sharp front lower skid-plate lip (`cx >= w - 12 && cy <= 16`) strictly crease-isolated from row y=15 intake!
          const onFrontSkid = cx >= w - 12 && cy >= 10 && cy <= 16 && cz >= Math.round(d * 0.24) && cz <= Math.round(d * 0.76)
          let sx = 0, sy = 0, sz = 0, spx = 0, spy = 0, spz = 0, cnt = 0
          let bx = 0, by = 0, bz = 0, bpx = 0, bpy = 0, bpz = 0, bw = 0
          const minDot = onFrontSkid ? 0.88 : touchesGlass ? 0.72 : isWide ? 0.78 : 0.42
          const sigma2 = onFrontSkid ? 0.014 : touchesGlass ? 0.032 : isWide ? 0.042 : 0.085
          const nNbrs = isWide ? 6 : 18
          for (let ni = 0; ni < nNbrs; ni++) {
            const dx = NBRS[ni][0] * stride, dy = NBRS[ni][1] * stride, dz = NBRS[ni][2] * stride, isAxis = NBRS[ni][3]
            if (onFrontSkid && dy !== 0) continue
            const nx = cx + dx, ny = cy + dy, nz = cz + dz
            if (nx < 0 || ny < 0 || nz < 0 || nx > w || ny > h || nz > d) continue
            const jj = cIdx[(ny * cd + nz) * cw + nx]
            if (jj < 0) continue
            const dnx = cNx[jj], dny = cNy[jj], dnz = cNz[jj], dmv = cMv[jj]
            const rx = dx + dnx * dmv, ry = dy + dny * dmv, rz = dz + dnz * dmv
            if (!isWide && isAxis) {
              sx += dnx; sy += dny; sz += dnz
              spx += rx; spy += ry; spz += rz
              cnt++
            }
            const dN = curX * dnx + curY * dny + curZ * dnz
            if (dN > minDot) {
              if (isWide) {
                const mx = cx + (dx >> 1), my = cy + (dy >> 1), mz = cz + (dz >> 1)
                const mj = cIdx[(my * cd + mz) * cw + mx]
                if (mj < 0 || curX * cNx[mj] + curY * cNy[mj] + curZ * cNz[mj] < 0.76) continue
              }
              const distW = isAxis ? 1.0 : 0.65
              const wBilat = distW * Math.exp(-((1 - dN) * (1 - dN)) / sigma2)
              bx += dnx * wBilat; by += dny * wBilat; bz += dnz * wBilat
              bpx += rx * wBilat; bpy += ry * wBilat; bpz += rz * wBilat
              bw += wBilat
            }
          }
          if (!isWide && !onFrontSkid && cnt < 2) continue
          const onEndFascia = !onFrontSkid && !touchesGlass && (cx <= Math.round(w * 0.20) || cx >= Math.round(w * 0.80)) && cy >= 17 && cy <= h - 6
          let shelfTarget = null
          if (pass < 4 && onEndFascia && Math.abs(curY) > 0.46) {
            const findVert = (step, maxNy) => {
              for (const dy of [step, step * 2, step * 3]) {
                const ny = cy + dy
                if (ny < 0 || ny > h) continue
                for (const dx of [0, -1, 1, -2, 2]) {
                  const nx = cx + dx
                  if (nx < 0 || nx > w) continue
                  const jj = cIdx[(ny * cd + cz) * cw + nx]
                  if (jj < 0) continue
                  if (Math.abs(cNx[jj]) > 0.42 && Math.abs(cNy[jj]) < maxNy) return jj
                }
              }
              return -1
            }
            const upJ = findVert(1, 0.78), dnJ = findVert(-1, 0.48)
            if (upJ >= 0 && dnJ >= 0 && cNx[upJ] * cNx[dnJ] > 0) {
              shelfTarget = [
                cNx[dnJ] * 0.62 + cNx[upJ] * 0.38,
                cNy[dnJ] * 0.62 + cNy[upJ] * 0.38,
                cNz[dnJ] * 0.62 + cNz[upJ] * 0.38,
              ]
            }
          }
          if (shelfTarget) {
            const blend = 0.80
            const tx = curX + (shelfTarget[0] - curX) * blend
            const ty = curY + (shelfTarget[1] - curY) * blend
            const tz = curZ + (shelfTarget[2] - curZ) * blend
            const tl = Math.hypot(tx, ty, tz) || 1
            nextNx[ii] = tx / tl; nextNy[ii] = ty / tl; nextNz[ii] = tz / tl
            const projMv = (spx * nextNx[ii] + spy * nextNy[ii] + spz * nextNz[ii]) / cnt
            nextMv[ii] = Math.max(-1.42, Math.min(1.42, curMv + (projMv - curMv) * 0.30))
          } else if (!isWide && !onFrontSkid && cnt >= 2) {
            const al = Math.hypot(sx, sy, sz) || 1
            const ax = sx / al, ay = sy / al, az = sz / al
            const dot = curX * ax + curY * ay + curZ * az
            if (dot < 0.74) {
              const blend = dot < 0.45 ? 0.62 : 0.40
              const tx = curX + (ax - curX) * blend
              const ty = curY + (ay - curY) * blend
              const tz = curZ + (az - curZ) * blend
              const tl = Math.hypot(tx, ty, tz) || 1
              nextNx[ii] = tx / tl; nextNy[ii] = ty / tl; nextNz[ii] = tz / tl
              const projMv = (spx * nextNx[ii] + spy * nextNy[ii] + spz * nextNz[ii]) / cnt
              nextMv[ii] = Math.max(-1.42, Math.min(1.42, curMv + (projMv - curMv) * 0.25))
            } else if (bw > 0.5) {
              const bl = Math.hypot(bx, by, bz) || 1
              const nbx = bx / bl, nby = by / bl, nbz = bz / bl
              const inBumperZone = (cx >= xFrontEnd || cx <= xRearEnd) && cy <= yBumperHi
              const blend = inBumperZone ? 0.58 : 0.52
              const tx = curX + (nbx - curX) * blend
              const ty = curY + (nby - curY) * blend
              const tz = curZ + (nbz - curZ) * blend
              const tl = Math.hypot(tx, ty, tz) || 1
              nextNx[ii] = tx / tl; nextNy[ii] = ty / tl; nextNz[ii] = tz / tl
              const projMv = (bpx * nextNx[ii] + bpy * nextNy[ii] + bpz * nextNz[ii]) / bw
              const mvBlend = inBumperZone ? 0.16 : 0.12
              nextMv[ii] = Math.max(-1.42, Math.min(1.42, curMv + (projMv - curMv) * mvBlend))
            }
          } else if (bw > 0.35) {
            const bl = Math.hypot(bx, by, bz) || 1
            const nbx = bx / bl, nby = by / bl, nbz = bz / bl
            const blend = onFrontSkid ? 0.55 : isWide ? 0.56 : 0.46
            const tx = curX + (nbx - curX) * blend
            const ty = curY + (nby - curY) * blend
            const tz = curZ + (nbz - curZ) * blend
            const tl = Math.hypot(tx, ty, tz) || 1
            nextNx[ii] = tx / tl; nextNy[ii] = ty / tl; nextNz[ii] = tz / tl
            const projMv = (bpx * nextNx[ii] + bpy * nextNy[ii] + bpz * nextNz[ii]) / bw
            if (onFrontSkid) {
              nextMv[ii] = Math.max(-1.42, Math.min(1.42, curMv + (projMv - curMv) * 0.42))
            } else if (isWide && !touchesGlass) {
              nextMv[ii] = Math.max(-1.42, Math.min(1.42, curMv + (projMv - curMv) * 0.14))
            } else if (!isWide) {
              nextMv[ii] = Math.max(-1.42, Math.min(1.42, curMv + (projMv - curMv) * 0.10))
            }
          }
        }
        // Smooth pure-glass corners (`windshield`, `side windows`, `rear glass`) across 22 multi-scale passes
        // (`strides 4 -> 3 -> 2 -> 1`, `dN > 0.52`, strong normal & 3D surface-plane fairing) so bumpy AI-GLB
        // side/quarter/rear glazing flattens into crystal-smooth automotive optical glass!
        if (pass < 22) {
          const gStride = pass < 5 ? 4 : pass < 10 ? 3 : pass < 16 ? 2 : 1
          for (let k = 0; k < glassCornerSet.length; k++) {
            const [ci, cx, cy, cz] = glassCornerSet[k]
            const ii = cIdx[ci]
            if (ii < 0) continue
            const curX = cNx[ii], curY = cNy[ii], curZ = cNz[ii], curMv = cMv[ii]
            let bx = 0, by = 0, bz = 0, bpx = 0, bpy = 0, bpz = 0, bw = 0
            for (let ni = 0; ni < 18; ni++) {
              const dx = NBRS[ni][0] * gStride, dy = NBRS[ni][1] * gStride, dz = NBRS[ni][2] * gStride
              const nx = cx + dx, ny = cy + dy, nz = cz + dz
              if (nx < 0 || ny < 0 || nz < 0 || nx > w || ny > h || nz > d) continue
              const jj = cIdx[(ny * cd + nz) * cw + nx]
              if (jj < 0) continue
              const dnx = cNx[jj], dny = cNy[jj], dnz = cNz[jj], dmv = cMv[jj]
              const dN = curX * dnx + curY * dny + curZ * dnz
              if (dN > 0.52) {
                const wB = Math.exp(-((1 - dN) * (1 - dN)) / 0.10) * (ni < 6 ? 1.0 : 0.72)
                bx += dnx * wB; by += dny * wB; bz += dnz * wB
                bpx += (dx + dnx * dmv) * wB; bpy += (dy + dny * dmv) * wB; bpz += (dz + dnz * dmv) * wB
                bw += wB
              }
            }
            if (bw > 0.35) {
              const bl = Math.hypot(bx, by, bz) || 1
              const tx = curX + (bx / bl - curX) * 0.62
              const ty = curY + (by / bl - curY) * 0.62
              const tz = curZ + (bz / bl - curZ) * 0.62
              const tl = Math.hypot(tx, ty, tz) || 1
              nextNx[ii] = tx / tl; nextNy[ii] = ty / tl; nextNz[ii] = tz / tl
              const projMv = (bpx * nextNx[ii] + bpy * nextNy[ii] + bpz * nextNz[ii]) / bw
              // Align glass corner displacement (`[-0.85, +0.85]`) with surrounding pillar/body fairing so curved
              // windshields & side windows meet A/B/C pillars flush without 1-cell stair cliffs while staying watertight!
              nextMv[ii] = Math.max(-0.85, Math.min(0.85, curMv * 0.72 + projMv * 0.22))
            }
          }
        }
        cNx.set(nextNx); cNy.set(nextNy); cNz.set(nextNz); cMv.set(nextMv)
      }
      for (let i = 0; i < nAll; i++) {
        surfMap.set(allKeys[i], packWord(cNx[i], cNy[i], cNz[i], cMv[i], cOpen[i]))
      }
      // Tag voxels adjacent to glass-corner-fair corners for Pixel-to-Cause provenance.
      for (let k = 0; k < glassCornerSet.length; k++) {
        const [, cx, cy, cz] = glassCornerSet[k]
        for (let dy = -1; dy <= 0; dy++) {
          const yy = cy + dy; if (yy < 0 || yy >= h) continue
          for (let dz = -1; dz <= 0; dz++) {
            const zz = cz + dz; if (zz < 0 || zz >= d) continue
            for (let dx = -1; dx <= 0; dx++) {
              const xx = cx + dx; if (xx < 0 || xx >= w) continue
              const vi = (yy * d + zz) * w + xx
              if (outsideKinds[vi]) voxelRule[vi] |= VOXEL_FAIR_GLASS_BIT
            }
          }
        }
      }
      // Smooth interior greenhouse cabin corners (inner A-pillars & roof headliner facing hollowed cabin air)
      // so first-person driver seat views see sleek straight diagonal A-pillars instead of jagged 2.5 cm stairs!
      const intKeys = []
      const intCoords = []
      const yCabinMin = Math.round(h * 0.44)
      for (let cy = yCabinMin; cy <= h; cy++) {
        for (let cz = 1; cz < d; cz++) {
          for (let cx = 1; cx < w; cx++) {
            const ci = (cy * cd + cz) * cw + cx
            if (surfMap.has(ci)) continue
            let hasNonG = false, hasG = false, hasIntAir = false, gx = 0, gy = 0, gz = 0
            for (let dy = -1; dy <= 0; dy++) {
              const yy = cy + dy; if (yy < 0 || yy >= h) continue
              for (let dz = -1; dz <= 0; dz++) {
                const zz = cz + dz; if (zz < 0 || zz >= d) continue
                for (let dx = -1; dx <= 0; dx++) {
                  const xx = cx + dx; if (xx < 0 || xx >= w) continue
                  const j = (yy * d + zz) * w + xx
                  const kv = outsideKinds[j]
                  if (kv) {
                    if ((kv & 15) === MAT_GLASS) hasG = true
                    else hasNonG = true
                    const sgn = 1
                    gx -= (dx + 0.5) * sgn; gy -= (dy + 0.5) * sgn; gz -= (dz + 0.5) * sgn
                  } else if (!extAir[j]) {
                    hasIntAir = true
                    gx += (dx + 0.5); gy += (dy + 0.5); gz += (dz + 0.5)
                  }
                }
              }
            }
            if (!hasNonG || !hasIntAir) continue
            const gl = Math.hypot(gx, gy, gz)
            if (gl < 1e-4) continue
            intKeys.push(ci)
            intCoords.push([cx, cy, cz, gx / gl, gy / gl, gz / gl, hasG ? 1 : 0])
          }
        }
      }
      if (intKeys.length > 0) {
        const nInt = intKeys.length
        const iIdx = new Int32Array(totalCorners).fill(-1)
        const iNx = new Float32Array(nInt), iNy = new Float32Array(nInt), iNz = new Float32Array(nInt), iMv = new Float32Array(nInt)
        const nINx = new Float32Array(nInt), nINy = new Float32Array(nInt), nINz = new Float32Array(nInt), nIMv = new Float32Array(nInt)
        for (let i = 0; i < nInt; i++) {
          iIdx[intKeys[i]] = i
          iNx[i] = intCoords[i][3]; iNy[i] = intCoords[i][4]; iNz[i] = intCoords[i][5]
        }
        for (let pass = 0; pass < 12; pass++) {
          nINx.set(iNx); nINy.set(iNy); nINz.set(iNz); nIMv.set(iMv)
          for (let i = 0; i < nInt; i++) {
            const cx = intCoords[i][0], cy = intCoords[i][1], cz = intCoords[i][2], touchesG = intCoords[i][6]
            const curX = iNx[i], curY = iNy[i], curZ = iNz[i], curMv = iMv[i]
            let bx = 0, by = 0, bz = 0, bpx = 0, bpy = 0, bpz = 0, bw = 0
            for (let ni = 0; ni < 18; ni++) {
              const dx = NBRS[ni][0], dy = NBRS[ni][1], dz = NBRS[ni][2]
              const nx = cx + dx, ny = cy + dy, nz = cz + dz
              if (nx < 0 || ny < 0 || nz < 0 || nx > w || ny > h || nz > d) continue
              const jj = iIdx[(ny * cd + nz) * cw + nx]
              if (jj < 0) continue
              const dnx = iNx[jj], dny = iNy[jj], dnz = iNz[jj], dmv = iMv[jj]
              const dN = curX * dnx + curY * dny + curZ * dnz
              if (dN > 0.50) {
                const wB = Math.exp(-((1 - dN) * (1 - dN)) / 0.08)
                bx += dnx * wB; by += dny * wB; bz += dnz * wB
                bpx += (dx + dnx * dmv) * wB; bpy += (dy + dny * dmv) * wB; bpz += (dz + dnz * dmv) * wB
                bw += wB
              }
            }
            if (bw > 0.85) {
              const bl = Math.hypot(bx, by, bz) || 1
              const tx = curX + (bx / bl - curX) * 0.52, ty = curY + (by / bl - curY) * 0.52, tz = curZ + (bz / bl - curZ) * 0.52
              const tl = Math.hypot(tx, ty, tz) || 1
              nINx[i] = tx / tl; nINy[i] = ty / tl; nINz[i] = tz / tl
              const projMv = (bpx * nINx[i] + bpy * nINy[i] + bpz * nINz[i]) / bw
              const lim = touchesG ? 0.24 : 0.72
              nIMv[i] = Math.max(-lim, Math.min(lim, curMv + (projMv - curMv) * 0.22))
            }
          }
          iNx.set(nINx); iNy.set(nINy); iNz.set(nINz); iMv.set(nIMv)
        }
        for (let i = 0; i < nInt; i++) {
          surfMap.set(intKeys[i], packWord(iNx[i], iNy[i], iNz[i], iMv[i], 22))
          const cx = intCoords[i][0], cy = intCoords[i][1], cz = intCoords[i][2]
          for (let dy = -1; dy <= 0; dy++) {
            const yy = cy + dy; if (yy < 0 || yy >= h) continue
            for (let dz = -1; dz <= 0; dz++) {
              const zz = cz + dz; if (zz < 0 || zz >= d) continue
              for (let dx = -1; dx <= 0; dx++) {
                const xx = cx + dx; if (xx < 0 || xx >= w) continue
                const vi = (yy * d + zz) * w + xx
                if (outsideKinds[vi]) voxelRule[vi] |= VOXEL_FAIR_CABIN_BIT
              }
            }
          }
        }
      }
      const keys = [...surfMap.keys()].sort((a, b) => a - b)
      const merged = new Uint32Array(keys.length * 2)
      for (let i = 0; i < keys.length; i++) { merged[i * 2] = keys[i]; merged[i * 2 + 1] = surfMap.get(keys[i]) }
      outsideSurface = merged
    }
    detailPng = built.pictureOf(outsideKinds)
  } else {
    throw new Error('GLB has no embedded PNG baseColorTexture and no --sheet/--mats were provided')
  }

  const outside = { kinds: outsideKinds, size: baked.size, per, low: [0, 0, 0] }
  const isPaint = (k) => k === paintKind

  // Compute cabin seats & driver eye from the baked shell.
  const { seats, eye, windscreen } = computeCabinSeatsAndEye(outsideKinds, baked.size, per)
  if (windscreen.moved) console.log(`seat: eye moved ${windscreen.moved.toFixed(2)} cells back for the windscreen (${windscreen.before.toFixed(2)} -> ${windscreen.distance?.toFixed(2)} m from its foot, limited by ${windscreen.limitedBy})`)

  // Clip the cabin to the shell. Use 11 mm cells on the hero for the driver’s close view of the rim.
  const cabX0 = Math.floor(w * 0.22), cabX1 = Math.ceil(w * 0.78)
  const cabY0 = Math.floor(h * 0.14), cabY1 = Math.ceil(h * 0.92)
  const cabZ0 = Math.floor(d * 0.10), cabZ1 = Math.ceil(d * 0.90)
  const insidePer = stage1.hero ? 9 : 8
  const cabinScale = insidePer / per
  const insideSize = [cabX1 - cabX0, cabY1 - cabY0, cabZ1 - cabZ0].map((span) => Math.ceil(span * cabinScale))
  const insideLow = [cabX0 / per, cabY0 / per, cabZ0 / per]
  const insideEmpty = { kinds: new Uint16Array(insideSize[0] * insideSize[1] * insideSize[2]), size: insideSize, per: insidePer, low: insideLow }
  // A modular cockpit pack (hero sub-meshes: dash, wheel, seats) replaces the voxel ones in the cabin look.
  const heroModules = stage1.hero ? resolveHeroModules(id, opts.heroModulesDir) : null
  const cab = cabinOf(cabin, insideEmpty, outside, { seats, eye, hero: Boolean(stage1.hero), modularCockpit: heroModulesHaveCockpit(heroModules) })
  const clipped = clipInteriorToShell({ kinds: cab.kinds, size: insideSize, per: insidePer, low: insideLow }, outside)
  const inside = { kinds: clipped.kinds, size: insideSize, per: insidePer, low: insideLow }

  // Inject real internal mechanical chassis, crash beams, firewall, pillars, and powertrain hardware (#584).
  const resolvedPowertrain = opts.powertrain ?? (id === 'saloon' || cabin === 'saloon' ? 'electric' : 'combustion')
  const mech = buildMechanicalInterior(outsideKinds, baked.size, {
    powertrain: resolvedPowertrain,
    wells,
    cabin: { seats, eye, per, low: [0, 0, 0] },
    avoidKind: paintKind,
    hero: Boolean(stage1.hero),
  })
  markVoxelDiff(outsideKinds, mech.kinds, 'chassis-fill')
  outsideKinds = mech.kinds
  // The chassis is laid in what was the cabin's air, so cabin cells lie inside it, unseen (#584: 444 on the Furia,
  // 14,013 on the Steiner, none on the Polygon once its floor is cut). They are kept: emptying them added 256 and
  // 2,116 faces, which a page draws and holds, and cut no part's box.
  if (builtProvenance) builtProvenance.voxelRule = voxelRule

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
  const wheelRow = (stage1.hero?.source.wheels ?? fromManifest?.wheels)?.slice(2).sort((a,b) => a.z-b.z)
  const footZLeft = +((wheelRow?.[0].z ?? zMin + 4) / per).toFixed(2)
  const footZRight = +((wheelRow?.[1].z ?? zMax - 4) / per).toFixed(2)
  const footY = +((frontW.y) / per).toFixed(2)
  const footReach = +Math.max(5.5, (frontW.r + 6.5) / per).toFixed(2)
  // A hero's feet start so that standing still each hub rests its tyre's radius over the road (its wheel spec,
  // page/wheel-spec.ts `footStart`); any other car's at its measured hub.
  const spec = HERO_VEHICLES[cabin]?.wheels
  const rearHubY = +(rearW.y / per).toFixed(2)
  // A car with a wheel manifest the same way, with the manifest's tyre on each axle (#961).
  const manifestStart = (well) => +(well.y / per + footReach * (1 - SUSPENSION_SAG) - well.r / per).toFixed(3)
  const startOf = (axle) => (fromManifest ? manifestStart(axle === 'rear' ? rearW : frontW)
    : spec ? footStart(spec, axle, axle === 'rear' ? rearHubY : footY, footReach) : footY)
  const frontX = +(frontW.x / per).toFixed(2)
  const rearX = +(rearW.x / per).toFixed(2)

  // A named archetype (`opts.handling`, a hero vehicle's own, sf/hero-vehicles.mjs) also carries its sport and heavy traits.
  const arch = HANDLING[opts.handling ?? cabin] ?? HANDLING.saloon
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
    ...(opts.handling ? { sport: arch.sport ?? 0, heavy: arch.heavy ?? 0 } : {}),
    feet: [
      { at: [frontX, startOf('front'), footZLeft], reach: footReach, steers: true, drives: false },
      { at: [frontX, startOf('front'), footZRight], reach: footReach, steers: true, drives: false },
      { at: [rearX, startOf('rear'), footZLeft], reach: footReach, steers: false, drives: true },
      { at: [rearX, startOf('rear'), footZRight], reach: footReach, steers: false, drives: true },
    ],
    wheels,
  }

  // Coarse physics body (`per = 1`) and far LODs (`per = 2`, `per = 1`).
  const bodyCoarse = coarser(outsideKinds, baked.size, 4)
  // Fill thin curved exterior fender/panel cells in `bodyCoarse` whenever >= 4 fine cells occupy the 4x4x4 block
  // so `SKIN_CLIP` bitmasks stay 100% watertight and never punch holes through carved fenders (#584).
  {
    const [cw, ch, cd] = bodyCoarse.size
    const modeCounts = new Map()
    for (let cy = 0; cy < ch; cy++) {
      const y0 = cy * 4, y1 = Math.min(h, y0 + 4)
      for (let cz = 0; cz < cd; cz++) {
        const z0 = cz * 4, z1 = Math.min(d, z0 + 4)
        for (let cx = 0; cx < cw; cx++) {
          const ci = (cy * cd + cz) * cw + cx
          if (bodyCoarse.kinds[ci]) continue
          const x0 = cx * 4, x1 = Math.min(w, x0 + 4)
          let nSolid = 0, bestK = 0, bestC = 0
          modeCounts.clear()
          for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
            const k = outsideKinds[(y * d + z) * w + x]
            if (!k) continue
            nSolid++
            const c = (modeCounts.get(k) ?? 0) + 1
            modeCounts.set(k, c)
            if (c > bestC || (c === bestC && k < bestK)) { bestC = c; bestK = k }
          }
          if (nSolid >= 4 && bestK) bodyCoarse.kinds[ci] = bestK
        }
      }
    }
    // Carve invisible static outer tyre cavities out of coarse physics `bodyCoarse` so cleaved noses rest flush on asphalt (#584).
    for (const wl of stage1.hero ? [] : wells) {
      for (let cy = 0; cy < ch; cy++) {
        const fy = (cy + 0.5) * 4
        if (fy >= wl.y + wl.r * 0.25) continue
        for (let cz = 0; cz < cd; cz++) {
          const fz = (cz + 0.5) * 4
          if (fz >= d * 0.24 && fz <= d * 0.76) continue
          for (let cx = 0; cx < cw; cx++) {
            const fx = (cx + 0.5) * 4
            if ((fx - wl.x) * (fx - wl.x) + (fy - wl.y) * (fy - wl.y) <= (wl.r * 0.94) ** 2) {
              bodyCoarse.kinds[(cy * cd + cz) * cw + cx] = 0
            }
          }
        }
      }
    }
  }
  const lod2 = coarser(outsideKinds, baked.size, 2)
  const lod1 = bodyCoarse

  const body = runsOf(bodyCoarse.kinds)
  body.roles = rolesOf(body.palette, isPaint)

  const surfaceB64 = encodeSurface(outsideSurface)
  // The cabin's surface words are made on the box it was laid in (`surfaceOf` closes over it); then both are cut to
  // the box of its filled cells, what a worn look costs (#584).
  const cabSurface = cab.laid > 0 && cab.surfaceOf ? cab.surfaceOf(inside.kinds) : null
  const cabinLook = cab.laid > 0 ? cropToFilled(inside, cabSurface) : null
  const cabSurfaceB64 = cabinLook?.surface?.length ? encodeSurface(cabinLook.surface) : ''
  // A mesh car's arches are baked empty, for the wheels page/wheels.ts draws; its outside looks get tyres and rims in
  // the same cylinders (`fillTyres`, #584), on copies: the physics body, the hero bake and the detail picture keep none.
  // A manifest car's arches are empty too, and its looks take the manifest's tyres the same way (#961).
  const tyreProfile = stage1.hero ? { feet: heroWheelsOf(stage1.hero.source, spec) }
    : fromManifest ? { feet: heroWheelsOf(fromManifest, null) } : null
  const tyreKinds = tyreProfile ? tyreKindsOf(wheels, paintKind) : null
  const tyred = (kinds, size, lookPer) => {
    if (!tyreProfile) return kinds
    const out = kinds.slice()
    fillTyres(out, size, lookPer, [0, 0, 0], motor, tyreProfile, tyreKinds.tyre, tyreKinds.rim, tyreKinds.rimShare, wheels ?? {})
    return out
  }
  const looks = [
    { size: baked.size, per: 4, low: [0, 0, 0], ...runsOf(tyred(outsideKinds, baked.size, 4)), surface: surfaceB64 },
    ...(cabinLook ? [{ size: cabinLook.size, per: inside.per, low: cabinLook.low, ...runsOf(cabinLook.kinds), ...(cabSurfaceB64 ? { surface: cabSurfaceB64 } : {}) }] : []),
    { size: lod2.size, per: 2, low: [0, 0, 0], ...runsOf(tyred(lod2.kinds, lod2.size, 2)) },
    { size: lod1.size, per: 1, low: [0, 0, 0], ...runsOf(tyred(lod1.kinds, lod1.size, 1)) },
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
  // Before the hero bake, so a look the page will not draw fails in seconds; nothing below changes the looks.
  const worn = assertPageDrawsLooks(record, id)

  if (exportMasksDir && builtClassified) {
    writeSemanticMasks(exportMasksDir, builtClassified, { assetId: id, assetType: kind, mode: 'full' })
  }

  const mechanical = mech.authored ? packHeroMechanical(mech.authored,baked.size) : null
  const hero = stage1.hero ? bakeHero(opts, { ...stage1.hero, baked, outside, eye, seats, bodyCoarse, mechanical, modules: heroModules }) : null
  if (hero) {
    record.heroCharts = hero.heroCharts
    record.heroWheels = hero.heroWheels
    Object.assign(record, withHeroModules(record, hero))
    if (hero.heroLod1Bytes) record.heroLod1Charts = hero.heroLod1Charts
    if (hero.heroLivery) record.heroLivery = hero.heroLivery
    if (hero.heroLamps) record.heroLamps = hero.heroLamps
  }
  if (mechanical) record.mechanical = mechanical
  // Where a manifest car's wheels are, for the page to carve and draw them as said (page/wheel-carve.ts `own`, #961).
  if (fromManifest) record.wheelProfile = tyreProfile.feet.map((f) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, +v.toFixed(3)])))
  const totalMs = +(performance.now() - t0).toFixed(0)
  const stage2Ms = +(performance.now() - s2Start).toFixed(0)

  return {
    record,
    ...(hero ? { heroBytes: hero.heroBytes } : {}),
    ...(hero?.heroLod1Bytes ? { heroLod1Bytes: hero.heroLod1Bytes } : {}),
    ...(hero?.heroSurfaceMaskBytes ? { heroSurfaceMaskBytes: hero.heroSurfaceMaskBytes } : {}),
    ...(hero?.heroSubMeshes ? { heroSubMeshes: hero.heroSubMeshes } : {}),
    ...(builtProvenance ? { provenance: builtProvenance } : {}),
    ...(builtClassified ? { classified: builtClassified } : {}),
    stats: {
      ms: totalMs,
      stage1Ms: stage1.stage1Ms,
      stage2Ms,
      cacheHit: stage1.cacheHit,
      cacheKey: stage1.cacheKey,
      size: baked.size,
      bodySize: bodyCoarse.size,
      metrics: baked.metrics,
      surfaceCorners: outsideSurface.length / 2,
      surfaceBytes: surfaceB64.length,
      detailBytes: detailPng?.length ?? 0,
      cabinCells: cab.laid,
      cabinClipped: clipped.clipped,
      // The cabin's box as laid and as kept, and what the page wears: each worn look's box and exposed faces.
      ...(cabinLook ? { cabinBox: { laid: inside.size, kept: cabinLook.size } } : {}),
      worn,
      chassisCells: mech.added,
      ...(hero ? { hero: hero.stats } : {}),
      wells,
      detail: detailStats,
      views: viewStats,
    },
  }
}

const SUB_MESH_SLOTS = new Set(['cockpit', 'engineBay', 'rim', 'boltOn'])
const SUB_MESH_VISIBILITY = new Set(['always', 'cabin', 'engineBay', 'wheel'])

function checkSubMeshFields({ slot, id, transform, maxDistCells, visibility }) {
  if (!SUB_MESH_SLOTS.has(slot) || typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id)
      || (transform !== undefined && (!Array.isArray(transform) || transform.length !== 16 || !transform.every(Number.isFinite)))
      || (maxDistCells !== undefined && !(typeof maxDistCells === 'number' && maxDistCells > 0))
      || (visibility !== undefined && !SUB_MESH_VISIBILITY.has(visibility))) {
    throw new Error(`invalid hero sub-mesh "${id}"`)
  }
}

/** Validate one existing sidecar against its descriptor (`<sha256>.hms` beside the record). */
function checkHmsSidecar(outDir, descriptor) {
  const { version, url, sha256, byteLength } = descriptor ?? {}
  if (version !== 1 || !/^[\da-f]{64}$/.test(sha256) || url !== `${sha256}.hms`) {
    throw new Error('invalid HMS1 descriptor')
  }
  const bytes = readFileSync(join(outDir, url))
  if (bytes.byteLength !== byteLength || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('HMS1 descriptor does not match the local sidecar')
  }
  validateHeroMesh(bytes)
}

/** Validate and write one HMS1 payload as `<sha256>.hms`, returning its descriptor. */
function writeHmsSidecar(outDir, bytes) {
  validateHeroMesh(bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const url = `${sha256}.hms`
  writeAtomic(join(outDir, url), bytes)
  return { version: 1, url, sha256, byteLength: bytes.byteLength }
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** A surface mask sidecar is a square RGBA8 PNG (`side` from its IHDR) named by its SHA-256. */
function surfaceMaskSide(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('hero surface mask is not a PNG')
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20)
  if (width !== height || width < 1 || width > 4096 || buf[24] !== 8 || buf[25] !== 6) throw new Error('hero surface mask must be a square 8-bit RGBA PNG')
  return width
}

function checkSurfaceMaskSidecar(outDir, descriptor) {
  const { url, sha256, byteLength, side } = descriptor ?? {}
  if (!/^[\da-f]{64}$/.test(sha256) || url !== `${sha256}.png`) throw new Error('invalid hero surface mask descriptor')
  const bytes = readFileSync(join(outDir, url))
  if (bytes.byteLength !== byteLength || createHash('sha256').update(bytes).digest('hex') !== sha256 || surfaceMaskSide(bytes) !== side) {
    throw new Error('hero surface mask descriptor does not match the local sidecar')
  }
}

function writeSurfaceMaskSidecar(outDir, bytes) {
  const side = surfaceMaskSide(bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const url = `${sha256}.png`
  writeAtomic(join(outDir, url), bytes)
  return { url, sha256, byteLength: bytes.byteLength, side }
}

/**
 * Publish a baked car: `<id>.json` plus its content-addressed HMS1 sidecars. `heroSubMeshes`
 * (`bakeHeroSubMesh` results: `{ slot, id, bytes, transform?, maxDistCells?, visibility? }`) are
 * independent buffers, each in its own 65,535-vertex space; the field is omitted when empty.
 * `heroLod1Bytes` is the coarse far exterior (`record.heroLod1`, charts in `record.heroLod1Charts`): a new
 * `heroBytes` without it drops any earlier `heroLod1`, so a far skin never outlives the LOD0 it was baked with.
 * `heroSurfaceMaskBytes` is the LOD0's lossless PNG surface mask (`record.heroSurfaceMask`, `<sha256>.png`); like
 * the lod1, a new `heroBytes` without one drops the old mask, since it addresses that LOD0's atlas UVs.
 * Merges/updates `index.json` in `outDir`.
 */
export function writeBakedCar(outDir, id, record, { heroBytes = null, heroSubMeshes = null, heroLod1Bytes = null, heroSurfaceMaskBytes = null } = {}) {
  assertPageDrawsLooks(record, id)
  let published = record
  if (heroSubMeshes) {
    if (!Array.isArray(heroSubMeshes)) throw new Error('heroSubMeshes must be an array')
    const ids = new Set()
    const subs = heroSubMeshes.map((sub) => {
      checkSubMeshFields(sub)
      if (ids.has(sub.id)) throw new Error(`duplicate hero sub-mesh "${sub.id}"`)
      ids.add(sub.id)
      if (!(sub.bytes instanceof Uint8Array)) throw new Error(`hero sub-mesh "${sub.id}" has no HMS1 bytes`)
      return {
        slot: sub.slot, id: sub.id, descriptor: writeHmsSidecar(outDir, sub.bytes),
        ...(sub.transform ? { transform: [...sub.transform] } : {}),
        ...(sub.maxDistCells !== undefined ? { maxDistCells: sub.maxDistCells } : {}),
        ...(sub.visibility ? { visibility: sub.visibility } : {}),
      }
    })
    const { heroSubMeshes: _old, ...rest } = published
    published = subs.length ? { ...rest, heroSubMeshes: subs } : rest
  } else if (record.heroSubMeshes !== undefined) {
    if (!Array.isArray(record.heroSubMeshes)) throw new Error('heroSubMeshes must be an array')
    for (const sub of record.heroSubMeshes) {
      checkSubMeshFields(sub)
      checkHmsSidecar(outDir, sub.descriptor)
    }
  }
  if (heroBytes) {
    published = { ...published, heroMesh: writeHmsSidecar(outDir, heroBytes) }
  } else if (record.heroMesh) {
    checkHmsSidecar(outDir, record.heroMesh)
  }
  if (heroLod1Bytes) {
    if (!heroBytes && !record.heroMesh) throw new Error('a hero lod1 needs a hero mesh')
    if (!Array.isArray(published.heroLod1Charts)) throw new Error('a hero lod1 needs heroLod1Charts')
    published = { ...published, heroLod1: writeHmsSidecar(outDir, heroLod1Bytes) }
  } else if (heroBytes) {
    const { heroLod1: _descriptor, heroLod1Charts: _charts, ...rest } = published
    published = rest
  } else if (record.heroLod1 !== undefined) {
    if (!Array.isArray(record.heroLod1Charts)) throw new Error('a hero lod1 needs heroLod1Charts')
    checkHmsSidecar(outDir, record.heroLod1)
  }
  if (heroSurfaceMaskBytes) {
    if (!heroBytes && !record.heroMesh) throw new Error('a hero surface mask needs a hero mesh')
    published = { ...published, heroSurfaceMask: writeSurfaceMaskSidecar(outDir, heroSurfaceMaskBytes) }
  } else if (heroBytes) {
    const { heroSurfaceMask: _mask, ...rest } = published
    published = rest
  } else if (record.heroSurfaceMask !== undefined) {
    checkSurfaceMaskSidecar(outDir, record.heroSurfaceMask)
  }
  const body = JSON.stringify(published)
  writeAtomic(join(outDir, `${id}.json`), body)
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
  writeAtomic(indexPath, JSON.stringify(index, null, 1))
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
    console.error('usage: node sf/bake-mesh.mjs --glb <file.glb> --out <lib-dir> --id <id> [--name "..."] [--long 184] [--tall 0.307] [--wide 0.435] [--cabin saloon|suv] [--sheet <png> --mats <png>] [--masks <dir>] [--export-masks <dir>] [--wheels <manifest.json>] [--hero-only] [--provenance] [--no-cache]')
    process.exit(1)
  }
  const outAbs = resolve(outDir)
  const { record, provenance, stats, heroBytes, heroSubMeshes, heroLod1Bytes, heroSurfaceMaskBytes } = bakeGlbToCar({
    glbPath: resolve(glbPath),
    id,
    hero: id === 'suv',
    heroOnly: flag('hero-only'),
    legacyHero: flag('legacy-hero'),
    outDir: outAbs,
    name: arg('name', id),
    long: Number(arg('long', '184')),
    fitTall: Number(arg('tall', '0')),
    fitWide: Number(arg('wide', '0')),
    flipFront: flag('flip-front'),
    bilateralIters: Number(arg('bilateral-iters', '3')),
    sheetPath: arg('sheet') ? resolve(arg('sheet')) : '',
    matsPath: arg('mats') ? resolve(arg('mats')) : '',
    cabin: arg('cabin', 'saloon'),
    colours: arg('colours', 'white,black,red,navy,silver').split(',').filter(Boolean),
    badges: !flag('no-badges'),
    tail: arg('tail') || undefined,
    panoramicRoof: !flag('no-glass-roof'),
    cache: !flag('no-cache'),
    ...(arg('cache') ? { cacheDir: resolve(arg('cache')) } : {}),
    ...(arg('masks') ? { maskDir: resolve(arg('masks')) } : {}),
    ...(arg('export-masks') ? { exportMasksDir: resolve(arg('export-masks')) } : {}),
    ...(arg('wheels') ? { wheelManifest: resolve(arg('wheels')) } : {}),
    provenance: !flag('no-provenance'),
  })
  const entry = writeBakedCar(outAbs, id, record, { heroBytes, heroSubMeshes, heroLod1Bytes, heroSurfaceMaskBytes })
  if (provenance) writeProvenance(join(outAbs, id), provenance)
  console.log(`baked ${id} (${record.name}) in ${stats.ms} ms (${stats.cacheHit ? 'cache hit' : 'cold'}: stage1 ${stats.stage1Ms} ms, stage2 ${stats.stage2Ms} ms) -> ${join(outAbs, entry.path)} (${(entry.bytes / 1024).toFixed(0)} KB)`)
  if (!stats.heroOnly && !stats.coarseOnly) {
    console.log(`  size=${stats.size.join('x')} body=${stats.bodySize.join('x')} surface=${stats.surfaceCorners} corners (${(stats.surfaceBytes / 1024).toFixed(0)} KB b64) detail=${(stats.detailBytes / 1024).toFixed(0)} KB cabin=${stats.cabinCells} cells (${stats.cabinClipped} clipped)`)
    console.log(`  metrics: yaw=${stats.metrics.yawDeg.toFixed(2)}° tall=${stats.metrics.finalTallRatio.toFixed(3)} wide=${stats.metrics.finalWideRatio.toFixed(3)} sym=${(stats.metrics.sidesAlike * 100).toFixed(1)}% leaky=${stats.metrics.leaky}`)
    console.log(`  wheels: ${stats.wells.map((w) => `(x=${w.x.toFixed(1)}, y=${w.y.toFixed(1)}, r=${w.r.toFixed(1)})`).join('  ')}`)
    console.log(`  detail counts: ${JSON.stringify(stats.detail)}`)
  } else if (stats.coarseOnly) {
    console.log(`  coarse-only: body=${stats.bodySize.join('x')} (${stats.coarseCells} cells, restBox=${stats.size.join('x')}, no fine skin)`)
    if (stats.metrics) console.log(`  metrics: yaw=${stats.metrics.yawDeg.toFixed(2)}° tall=${stats.metrics.finalTallRatio.toFixed(3)} wide=${stats.metrics.finalWideRatio.toFixed(3)}`)
    if (stats.wells) console.log(`  wheels: ${stats.wells.map((w) => `(x=${w.x.toFixed(1)}, y=${w.y.toFixed(1)}, r=${w.r.toFixed(1)})`).join('  ')}`)
  }
  if (stats.hero) {
    const h = stats.hero
    console.log(`  hero (${h.source ?? 'legacy'}): ${h.triangles} tris (${h.vertices} verts), ${(h.byteLength / 1024).toFixed(1)} KB hms (${(h.immutableBytes / 1024).toFixed(1)} KB total), deform=${h.deform?.status === 'measured' ? `${h.deform.deformedSurface.toFixed(3)} (centroids ${h.deform.centroids.toFixed(3)}, ${h.deform.samples} samples)` : h.deform?.status ?? '?'}, cabin=${h.cabin?.clear}/${h.cabin?.rays} (${h.ms} ms)`)
    if (h.lod1) console.log(`  hero lod1: ${h.lod1.triangles} tris (${h.lod1.vertices} verts), ${(h.lod1.byteLength / 1024).toFixed(1)} KB hms`)
  }
}
