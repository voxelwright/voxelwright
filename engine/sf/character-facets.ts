import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseCharacterPack, type CharacterAsset, type CharacterImage } from '../page/character-format.ts'
import { readPng } from './detail.ts'
import type { CharacterManifest, CharacterManifestEntry } from './character-pack.ts'
import type { Floats, Mask, Picture } from './shapes.ts'

/** A part of a character with its own corner normals. */
export interface FacetMesh { pos: Floats; nrm: Floats; uv: Floats; indices: Uint32Array<ArrayBuffer> }
/** A decimated part, with its tangents as the pack stores them. */
export interface LowMesh extends FacetMesh { tan: Floats }
/** How faceted a character's shading is (`facetMetrics`). */
export interface FacetLook {
  areaM2: number
  /** Metres of facet edge to a square metre of surface. */
  edgeDensity: number
  /** The share of neighbouring texel pairs that bend gradually. */
  curvedShare: number
}
export interface FacetBakeOptions {
  source: readonly FacetMesh[]
  low: readonly LowMesh[]
  /** Pixels a side. */
  size?: number
  maxTurnDeg?: number
}
/** Gives a normal map's pixels, or null where there is none to read. */
export type DecodeMap = (image: CharacterImage) => Picture | null
/** What is drawn at each texel of a material's `size` by `size` UV grid (`shadingNormalField`). */
export interface NormalField { size: number; normal: Floats; covered: Mask; texelArea: Floats }

// Style C facets for packed characters (#1065).
//
// The Tripo sources are faceted low-poly: the quilt pyramids, trouser planes and cap panels are real geometry in the
// 120K-triangle GLB, shaded by the source's own per-corner normals (hard across a facet edge, soft across the face's
// small triangles). A crowd budget of 8K triangles cannot keep them, so the importer transfers them: it bakes a
// tangent-space normal map whose every texel holds the source's authored shading normal, expressed in the tangent
// frame the game shader builds on the decimated mesh (`characters.ts` evalCharacter). Baking flat face normals
// instead was tried and rejected in review (#1065): it turned the generator's tiny face and zip triangles into hard
// steps the sheets do not have. The transfer is through UV space: the
// decimated mesh inherits the source's UVs, so the source triangle under a texel is the surface the low triangle
// stands in for there. Silhouette and the big planes come from the creased low mesh; the fine facets from the map.
//
// `shadingNormalField` reads a pack back the way the shader would (vertex normal + map) for the facet check.
//
// The facet check (#1065), run by hand until the shipped roster is repacked with facets:
//   node engine/sf/character-facets.ts [file.chr ...]   (default: every pack in engine/sf/characters)
// It reads each `.chr` the way the shader shades it and compares it with the source's authored shading, which the
// importer measured from the source GLB (`sourceFacets` in the manifest). A pack fails when its facet edges per
// square metre are off the source's by more than EDGE_RATIO either way (facets blended away or cut coarse, or small
// triangles turned into hard steps), when more of its surface bends gradually than the source's by over CURVE_SLACK
// (planes shaded round), or when it has no source reference (packed without the facet stage). Measured on the
// elder: the #1056 pack keeps 50% of the source's edges and bends 0.34 of its surface against 0.24; a 16K pack with
// crease normals and no map keeps 68%; a bake of flat face normals has 157% (all faulted in review); the
// authored-shading bake has 99% and passes, yet review 3 still rated the elder's quilt hem and face further from the
// sheet than before. The check measures fidelity to the source, not to the sheet: where the source's own triangles
// differ from the drawing, it cannot see it.

/** Barycentric texel walk over one triangle in UV space (`size` px); calls `visit(texel, w0, w1, w2)`. */
function rasterUv(size: number, u0: number, v0: number, u1: number, v1: number, u2: number, v2: number, visit: (p: number, w0: number, w1: number, w2: number) => void) {
  const x0 = u0 * size, y0 = v0 * size, x1 = u1 * size, y1 = v1 * size, x2 = u2 * size, y2 = v2 * size
  const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
  if (!(Math.abs(area) > 1e-12)) return
  const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2))), bx1 = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)))
  const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2))), by1 = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)))
  for (let y = by0; y <= by1; y++) {
    const qy = y + 0.5
    for (let x = bx0; x <= bx1; x++) {
      const qx = x + 0.5
      const w0 = ((x1 - qx) * (y2 - qy) - (x2 - qx) * (y1 - qy)) / area
      const w1 = ((x2 - qx) * (y0 - qy) - (x0 - qx) * (y2 - qy)) / area
      const w2 = 1 - w0 - w1
      if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue
      visit(y * size + x, w0, w1, w2)
    }
  }
}

/**
 * The source's shading normals as its modeller authored them (each corner's own normal, interpolated across the face)
 * written into a `size`² UV grid. `meshes` are `{ pos, nrm, uv, indices }`; a corner normal facing away from its face
 * falls back to the face's plane. Returns `{ normal: Float32Array(size*size*3), covered: Uint8Array, overlap }`; `overlap`
 * counts texels claimed by two faces more than 30 degrees apart (overlapping UV islands make the transfer ambiguous).
 */
export function sourceFaceNormals(meshes: readonly FacetMesh[], size: number, { grow = 4 } = {}) {
  const normal = new Float32Array(size * size * 3)
  const covered = new Uint8Array(size * size)
  let overlap = 0
  const cos30 = Math.cos(Math.PI / 6)
  for (const mesh of meshes) {
    const { pos, nrm, uv, indices } = mesh
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2]
      const ux = pos[b * 3] - pos[a * 3], uy = pos[b * 3 + 1] - pos[a * 3 + 1], uz = pos[b * 3 + 2] - pos[a * 3 + 2]
      const vx = pos[c * 3] - pos[a * 3], vy = pos[c * 3 + 1] - pos[a * 3 + 1], vz = pos[c * 3 + 2] - pos[a * 3 + 2]
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
      const l = Math.hypot(nx, ny, nz)
      if (!(l > 0)) continue
      nx /= l; ny /= l; nz /= l
      rasterUv(size, uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1], uv[c * 2], uv[c * 2 + 1], (p: number, w0: number, w1: number, w2: number) => {
        let x = w0 * nrm[a * 3] + w1 * nrm[b * 3] + w2 * nrm[c * 3]
        let y = w0 * nrm[a * 3 + 1] + w1 * nrm[b * 3 + 1] + w2 * nrm[c * 3 + 1]
        let z = w0 * nrm[a * 3 + 2] + w1 * nrm[b * 3 + 2] + w2 * nrm[c * 3 + 2]
        const k = Math.hypot(x, y, z)
        if (k > 1e-6 && x * nx + y * ny + z * nz > 0) { x /= k; y /= k; z /= k } else { x = nx; y = ny; z = nz }
        const o = p * 3
        // A texel on an edge two faces share is not an overlap; one deep inside both is.
        const inside = w0 > 0.05 && w1 > 0.05 && w2 > 0.05
        if (covered[p] && inside && normal[o] * x + normal[o + 1] * y + normal[o + 2] * z < cos30) overlap++
        normal[o] = x; normal[o + 1] = y; normal[o + 2] = z
        covered[p] = 1
      })
    }
  }
  // The decimated triangles' UVs reach a little past the source's island edges; grow each island so those texels take
  // the facet beside them instead of the low surface's own normal (a dark line along every seam).
  for (let pass = 0; pass < grow; pass++) {
    const add: number[] = []
    for (let p = 0; p < size * size; p++) {
      if (covered[p]) continue
      const x = p % size, y = (p / size) | 0
      for (const q of [x > 0 ? p - 1 : -1, x < size - 1 ? p + 1 : -1, y > 0 ? p - size : -1, y < size - 1 ? p + size : -1]) {
        if (q >= 0 && covered[q]) { add.push(p, q); break }
      }
    }
    for (let i = 0; i < add.length; i += 2) {
      const p = add[i], q = add[i + 1]
      normal[p * 3] = normal[q * 3]; normal[p * 3 + 1] = normal[q * 3 + 1]; normal[p * 3 + 2] = normal[q * 3 + 2]
      covered[p] = 1
    }
  }
  return { normal, covered, overlap }
}

/** The shader's tangent frame at a texel of a low triangle: `[n, t, b]` after Gram-Schmidt, as evalCharacter builds it. */
function frameAt(nrm: Floats, tan: Floats, a: number, b: number, c: number, w0: number, w1: number, w2: number, out: Float64Array<ArrayBuffer>) {
  let nx = w0 * nrm[a * 3] + w1 * nrm[b * 3] + w2 * nrm[c * 3]
  let ny = w0 * nrm[a * 3 + 1] + w1 * nrm[b * 3 + 1] + w2 * nrm[c * 3 + 1]
  let nz = w0 * nrm[a * 3 + 2] + w1 * nrm[b * 3 + 2] + w2 * nrm[c * 3 + 2]
  const nl = Math.hypot(nx, ny, nz) || 1
  nx /= nl; ny /= nl; nz /= nl
  let tx = w0 * tan[a * 4] + w1 * tan[b * 4] + w2 * tan[c * 4]
  let ty = w0 * tan[a * 4 + 1] + w1 * tan[b * 4 + 1] + w2 * tan[c * 4 + 1]
  let tz = w0 * tan[a * 4 + 2] + w1 * tan[b * 4 + 2] + w2 * tan[c * 4 + 2]
  const tw = w0 * tan[a * 4 + 3] + w1 * tan[b * 4 + 3] + w2 * tan[c * 4 + 3] < 0 ? -1 : 1
  const d = tx * nx + ty * ny + tz * nz
  tx -= nx * d; ty -= ny * d; tz -= nz * d
  const tl = Math.hypot(tx, ty, tz)
  if (!(tl > 1e-5)) return false
  tx /= tl; ty /= tl; tz /= tl
  // bVec = cross(n, tVec) * w
  const bx = (ny * tz - nz * ty) * tw, by = (nz * tx - nx * tz) * tw, bz = (nx * ty - ny * tx) * tw
  out[0] = nx; out[1] = ny; out[2] = nz; out[3] = tx; out[4] = ty; out[5] = tz; out[6] = bx; out[7] = by; out[8] = bz
  return true
}

/**
 * Bakes the source's authored shading normals into a tangent-space normal map for the low meshes (`{ pos, nrm, tan, uv, indices }`,
 * tangents as stored in the pack). Returns `{ rgba, size, stats }`; `rgba` is ready for `writePng`.
 * A texel whose source normal faces more than `maxTurnDeg` away from the low surface keeps the low normal: there the
 * UV transfer landed on another layer of cloth.
 */
export function bakeFacetNormalMap({ source, low, size = 1024, maxTurnDeg = 87 }: FacetBakeOptions) {
  const src = sourceFaceNormals(source, size)
  const ts = new Float32Array(size * size * 3)
  const got = new Uint8Array(size * size)
  const f = new Float64Array(9)
  const cosMax = Math.cos((maxTurnDeg * Math.PI) / 180)
  let texels = 0, fromSource = 0, turned = 0
  for (const { nrm, tan, uv, indices } of low) {
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2]
      rasterUv(size, uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1], uv[c * 2], uv[c * 2 + 1], (p: number, w0: number, w1: number, w2: number) => {
        if (!frameAt(nrm, tan, a, b, c, w0, w1, w2, f)) return
        texels++
        let hx = f[0], hy = f[1], hz = f[2]
        if (src.covered[p]) {
          const sx = src.normal[p * 3], sy = src.normal[p * 3 + 1], sz = src.normal[p * 3 + 2]
          if (sx * f[0] + sy * f[1] + sz * f[2] >= cosMax) { hx = sx; hy = sy; hz = sz; fromSource++ } else turned++
        }
        const o = p * 3
        ts[o] = hx * f[3] + hy * f[4] + hz * f[5]
        ts[o + 1] = hx * f[6] + hy * f[7] + hz * f[8]
        ts[o + 2] = hx * f[0] + hy * f[1] + hz * f[2]
        got[p] = 1
      })
    }
  }
  // Grow each island a few texels so bilinear filtering and mips at its border read its own normals.
  for (let pass = 0; pass < 6; pass++) {
    const add: number[] = []
    for (let p = 0; p < size * size; p++) {
      if (got[p]) continue
      const x = p % size, y = (p / size) | 0
      let sx = 0, sy = 0, sz = 0, n = 0
      for (const q of [x > 0 ? p - 1 : -1, x < size - 1 ? p + 1 : -1, y > 0 ? p - size : -1, y < size - 1 ? p + size : -1]) {
        if (q >= 0 && got[q]) { sx += ts[q * 3]; sy += ts[q * 3 + 1]; sz += ts[q * 3 + 2]; n++ }
      }
      if (n) add.push(p, sx / n, sy / n, sz / n)
    }
    for (let i = 0; i < add.length; i += 4) { const p = add[i]; ts[p * 3] = add[i + 1]; ts[p * 3 + 1] = add[i + 2]; ts[p * 3 + 2] = add[i + 3]; got[p] = 1 }
  }
  const rgba = new Uint8Array(size * size * 4)
  for (let p = 0; p < size * size; p++) {
    let x = 0, y = 0, z = 1
    if (got[p]) {
      x = ts[p * 3]; y = ts[p * 3 + 1]; z = ts[p * 3 + 2]
      const l = Math.hypot(x, y, z) || 1
      x /= l; y /= l; z /= l
    }
    rgba[p * 4] = Math.round((x * 0.5 + 0.5) * 255)
    rgba[p * 4 + 1] = Math.round((y * 0.5 + 0.5) * 255)
    rgba[p * 4 + 2] = Math.round((z * 0.5 + 0.5) * 255)
    rgba[p * 4 + 3] = 255
  }
  return { rgba, size, stats: { texels, fromSource, turned, sourceOverlap: src.overlap } }
}

/**
 * What the shader shades with, per texel of material `materialIndex`'s UV space: the interpolated vertex normal, bent
 * by the normal map when the material has one (`map` = decoded RGBA `{ width, height, data }` or null). Returns
 * `{ size, normal: Float32Array(size*size*3) in mesh space, covered, texelArea: Float32Array (mesh units² per texel) }`.
 */
export function shadingNormalField(asset: CharacterAsset, materialIndex: number, map: Picture | null, size: number): NormalField {
  const F = 12
  const sv = asset.staticVertices
  const n = asset.vertexCount
  const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), tan = new Float32Array(n * 4), uv = new Float32Array(n * 2)
  for (let v = 0; v < n; v++) {
    pos.set(sv.subarray(v * F, v * F + 3), v * 3)
    nrm.set(sv.subarray(v * F + 3, v * F + 6), v * 3)
    tan.set(sv.subarray(v * F + 6, v * F + 10), v * 4)
    uv.set(sv.subarray(v * F + 10, v * F + 12), v * 2)
  }
  const normal = new Float32Array(size * size * 3)
  const covered = new Uint8Array(size * size)
  const texelArea = new Float32Array(size * size)
  const f = new Float64Array(9)
  for (const prim of asset.primitives) {
    if (prim.materialIndex !== materialIndex) continue
    for (let k = prim.firstIndex; k < prim.firstIndex + prim.indexCount; k += 3) {
      const a = asset.indices[k], b = asset.indices[k + 1], c = asset.indices[k + 2]
      const ux = pos[b * 3] - pos[a * 3], uy = pos[b * 3 + 1] - pos[a * 3 + 1], uz = pos[b * 3 + 2] - pos[a * 3 + 2]
      const vx = pos[c * 3] - pos[a * 3], vy = pos[c * 3 + 1] - pos[a * 3 + 1], vz = pos[c * 3 + 2] - pos[a * 3 + 2]
      const area3 = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
      const areaUv = 0.5 * Math.abs((uv[b * 2] - uv[a * 2]) * (uv[c * 2 + 1] - uv[a * 2 + 1]) - (uv[c * 2] - uv[a * 2]) * (uv[b * 2 + 1] - uv[a * 2 + 1])) * size * size
      if (!(areaUv > 0)) continue
      const perTexel = area3 / areaUv
      rasterUv(size, uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1], uv[c * 2], uv[c * 2 + 1], (p: number, w0: number, w1: number, w2: number) => {
        if (!frameAt(nrm, tan, a, b, c, w0, w1, w2, f)) return
        let x = f[0], y = f[1], z = f[2]
        if (map) {
          const mx = Math.min(map.width - 1, Math.floor((((p % size) + 0.5) / size) * map.width))
          const my = Math.min(map.height - 1, Math.floor(((((p / size) | 0) + 0.5) / size) * map.height))
          const o = (my * map.width + mx) * 4
          const sx = (map.data[o] / 255) * 2 - 1, sy = (map.data[o + 1] / 255) * 2 - 1, sz = Math.max((map.data[o + 2] / 255) * 2 - 1, 0.05)
          x = f[3] * sx + f[6] * sy + f[0] * sz
          y = f[4] * sx + f[7] * sy + f[1] * sz
          z = f[5] * sx + f[8] * sy + f[2] * sz
          const l = Math.hypot(x, y, z) || 1
          x /= l; y /= l; z /= l
        }
        normal[p * 3] = x; normal[p * 3 + 1] = y; normal[p * 3 + 2] = z
        covered[p] = 1
        texelArea[p] = perTexel
      })
    }
  }
  return { size, normal, covered, texelArea }
}

/** Angle between neighbouring texels' shading normals that counts as a facet edge (degrees). */
export const FACET_EDGE_DEG = 10
/** Neighbouring texels whose normals differ by this much but less than 5 degrees are a curve, not a plane or an edge. */
const CURVE_MIN_DEG = 1.5, CURVE_MAX_DEG = 5

/**
 * How faceted a character's shading is, measured over every textured material's UV space at `size`² texels:
 * `edgeDensity`, metres of facet edge (neighbouring shading normals more than FACET_EDGE_DEG apart) per square metre of
 * surface, and `curvedShare`, the share of neighbouring texel pairs that bend gradually (CURVE_MIN_DEG to
 * CURVE_MAX_DEG), which is what reads as smooth and rubbery. `decodeMap(image)` returns `{ width, height, data }` RGBA
 * or null; pass null to ignore normal maps.
 */
export function facetMetrics(asset: CharacterAsset, decodeMap: DecodeMap | null, size = 1024): FacetLook {
  const m = asset.rootNorm
  const metresPerUnit = Math.hypot(m[0], m[1], m[2]) / 10
  const cosEdge = Math.cos((FACET_EDGE_DEG * Math.PI) / 180)
  const cosLo = Math.cos((CURVE_MIN_DEG * Math.PI) / 180), cosHi = Math.cos((CURVE_MAX_DEG * Math.PI) / 180)
  let area = 0, edge = 0, curved = 0, pairs = 0
  for (let mi = 0; mi < asset.materials.length; mi++) {
    if (!asset.primitives.some((p) => p.materialIndex === mi)) continue
    const ni = asset.materials[mi].normalImage
    const map = decodeMap && ni >= 0 && asset.images[ni]?.bytes.byteLength ? decodeMap(asset.images[ni]) : null
    const f = shadingNormalField(asset, mi, map, size)
    for (let p = 0; p < size * size; p++) {
      if (!f.covered[p]) continue
      const a = f.texelArea[p] * metresPerUnit * metresPerUnit
      area += a
      const side = Math.sqrt(a)
      const x = p % size
      for (const q of [x < size - 1 ? p + 1 : -1, p + size < size * size ? p + size : -1]) {
        if (q < 0 || !f.covered[q]) continue
        const d = f.normal[p * 3] * f.normal[q * 3] + f.normal[p * 3 + 1] * f.normal[q * 3 + 1] + f.normal[p * 3 + 2] * f.normal[q * 3 + 2]
        pairs++
        if (d < cosEdge) edge += side
        else if (d <= cosLo && d > cosHi) curved++
      }
    }
  }
  return { areaM2: area, edgeDensity: area > 0 ? edge / area : 0, curvedShare: pairs ? curved / pairs : 0 }
}

/** The source parts of `asset`, one per material: `{ materialIndex, pos, nrm, uv, indices }` with its own corner normals. */
export function sourceMeshes(asset: CharacterAsset) {
  const F = 12, sv = asset.staticVertices, n = asset.vertexCount
  const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), uv = new Float32Array(n * 2)
  for (let v = 0; v < n; v++) {
    pos.set(sv.subarray(v * F, v * F + 3), v * 3)
    nrm.set(sv.subarray(v * F + 3, v * F + 6), v * 3)
    uv.set(sv.subarray(v * F + 10, v * F + 12), v * 2)
  }
  return asset.primitives.map((p) => ({ materialIndex: p.materialIndex, pos, nrm, uv, indices: asset.indices.subarray(p.firstIndex, p.firstIndex + p.indexCount) }))
}

// ── The facet check ──

/**
 * A pack's facet edges per square metre stay within this factor of its source's: under it, facets were blended away
 * or cut coarse; over it, the generator's small triangles became hard steps the sheet does not draw (review 2, #1065).
 */
export const EDGE_RATIO = 1.25
/** How much more of a pack's surface may bend gradually than its source's. */
export const CURVE_SLACK = 0.05

function decodeMap(image: CharacterImage) {
  if (image.mimeType !== 'image/png') throw new Error(`normal map is ${image.mimeType}, the check reads PNG`)
  return readPng(image.bytes)
}

/** Every reason the pack at `path` fails the Style C facet look, and what was measured. */
export function facetFaults(path: string, reference: FacetLook | null) {
  const buf = readFileSync(path)
  const asset = parseCharacterPack(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  const got = facetMetrics(asset, decodeMap)
  const faults: string[] = []
  if (!reference) {
    faults.push('no sourceFacets in the manifest: packed without the facet stage (npm --prefix engine run character)')
  } else {
    const ratio = got.edgeDensity / Math.max(1e-6, reference.edgeDensity)
    if (ratio < 1 / EDGE_RATIO || ratio > EDGE_RATIO) {
      faults.push(`${got.edgeDensity.toFixed(0)} m of facet edge per m² (> ${FACET_EDGE_DEG} deg) is ${(100 * ratio).toFixed(0)}% of the source's ${reference.edgeDensity.toFixed(0)} (needs ${(100 / EDGE_RATIO).toFixed(0)} to ${100 * EDGE_RATIO}%)`)
    }
    if (got.curvedShare > reference.curvedShare + CURVE_SLACK) {
      faults.push(`${got.curvedShare.toFixed(2)} of the surface bends gradually against the source's ${reference.curvedShare.toFixed(2)} (allowed +${CURVE_SLACK})`)
    }
  }
  return { got, faults }
}

function manifestEntry(file: string): CharacterManifestEntry | null {
  const manifest = join(dirname(file), 'manifest.json')
  if (!existsSync(manifest)) return null
  // character-pack.ts writes it.
  const list = (JSON.parse(readFileSync(manifest, 'utf8')) as Partial<CharacterManifest>).characters ?? []
  return list.find((c) => c.file === basename(file)) ?? null
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const shipped = join(dirname(fileURLToPath(import.meta.url)), 'characters')
  const args = process.argv.slice(2)
  const files = args.length
    ? args
    : readdirSync(shipped).filter((f) => f.endsWith('.chr')).sort().map((f) => join(shipped, f))
  let failed = 0
  for (const file of files) {
    const ref = manifestEntry(file)?.sourceFacets ?? null
    const { got, faults } = facetFaults(file, ref)
    const line = `${basename(file)}: ${got.edgeDensity.toFixed(0)} m/m² of facet edge` + (ref ? ` (source ${ref.edgeDensity.toFixed(0)})` : '') +
      `, curved ${got.curvedShare.toFixed(2)}` + (ref ? ` (source ${ref.curvedShare.toFixed(2)})` : '')
    if (faults.length) { failed++; console.log(`  FAIL ${line}\n       ${faults.join('\n       ')}`) } else console.log(`  ok   ${line}`)
  }
  console.log(`character-facets: ${files.length - failed}/${files.length} packs keep the source's facets`)
  if (failed) process.exit(1)
}
