#!/usr/bin/env node
// Single repo SF verification and Gate 1 CLI for sculpted vehicles (#2213).
// Serves directly from this repository checkout (zero private engine forks),
// routes GPU captures through `node engine/heavy.mjs` (never private locks),
// and runs exact GLB-triangle driver-fit checks with hard zero-match guards.
//
// Usage:
//   node engine/factory/sculpt/sf-verify.mjs --gate1 <exterior.glb> --out <dir> [--paint mirror|silver|authored]
//   node engine/factory/sculpt/sf-verify.mjs --full <pkg-or-glb> --spec <rig.json> --out <dir> [--night] [--skip-gpu]
//   node engine/factory/sculpt/sf-verify.mjs --check-driver <glb-or-pkg> --spec <rig.json> [--out <dir>]

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeSculptedGlb, SCULPTED_VERTEX_STRIDE } from '../../page/sculpted-car-decode.ts'
import { defaultSculptedCarManifest, getSculptedCarManifest } from '../../page/sculpted-car-manifest.ts'
import {
  GLB_CHUNK_BIN,
  GLB_CHUNK_JSON,
  GLB_MAGIC,
  GLB_VERSION,
  inspectSculptedGlbFile,
  inspectVlodFile,
} from '../../sf/vlod-read.mjs'
import {
  assertNonBlankFrame,
  assertZeroSessionErrors,
  gitStamp,
  stopStartedDaemon,
} from '../../sf/workbench.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ENGINE_ROOT = resolve(HERE, '../..')
export const REPO_ROOT = resolve(ENGINE_ROOT, '..')
const HEAVY_SCRIPT = join(ENGINE_ROOT, 'heavy.mjs')
const WORKBENCH_SCRIPT = join(ENGINE_ROOT, 'sf', 'workbench.mjs')

export const VALID_PAINTS = Object.freeze(['mirror', 'silver', 'authored'])
export const DEFAULT_DRIVER_THRESHOLDS = Object.freeze({
  maxHandToRimMm: 15,
  minPedalClearanceMm: 0.1,
  maxPedalReachMm: 25,
  minHeadroomMm: 35,
})

const DEFAULT_SHOE_SIZE_M = Object.freeze([0.275, 0.092, 0.098]) // length (+X), height (+Y), width (+Z)
const DEFAULT_STEER_CHECK_ANGLES = Object.freeze([0, 0.55, -0.55])
const DEFAULT_THROTTLE_STROKES = Object.freeze([0, 0.5, 1.0])
const DEFAULT_BRAKE_STROKES = Object.freeze([0, 1.0])

// ── Vector & Matrix Math ──────────────────────────────────────────────────────

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s]
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const len3 = (a) => Math.hypot(a[0], a[1], a[2])
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
const unit3 = (a) => {
  const l = len3(a)
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]
}
const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))

const MAT4_ID = Object.freeze([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
])

function mulMat4(a, b) {
  const out = new Array(16)
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3]
    out[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function trsToMat4(t, r, s) {
  const tx = t?.[0] ?? 0, ty = t?.[1] ?? 0, tz = t?.[2] ?? 0
  const sx = s?.[0] ?? 1, sy = s?.[1] ?? 1, sz = s?.[2] ?? 1
  const qx = r?.[0] ?? 0, qy = r?.[1] ?? 0, qz = r?.[2] ?? 0, qw = r?.[3] ?? 1
  const ql = Math.hypot(qx, qy, qz, qw) || 1
  const x = qx / ql, y = qy / ql, z = qz / ql, w = qw / ql
  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z
  return [
    (1 - 2 * (yy + zz)) * sx, (2 * (xy + wz)) * sx, (2 * (xz - wy)) * sx, 0,
    (2 * (xy - wz)) * sy, (1 - 2 * (xx + zz)) * sy, (2 * (yz + wx)) * sy, 0,
    (2 * (xz + wy)) * sz, (2 * (yz - wx)) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ]
}

function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ]
}

/** Rodrigues rotation of point `p` around `[pivot, unit(axis)]` by `angleRad`. */
export function rotatePointAroundAxis(p, pivot, axis, angleRad) {
  if (Math.abs(angleRad) < 1e-12) return [p[0], p[1], p[2]]
  const k = unit3(axis)
  const v = sub3(p, pivot)
  const c = Math.cos(angleRad)
  const s = Math.sin(angleRad)
  const kv = cross3(k, v)
  const kdotv = dot3(k, v)
  return [
    pivot[0] + v[0] * c + kv[0] * s + k[0] * kdotv * (1 - c),
    pivot[1] + v[1] * c + kv[1] * s + k[1] * kdotv * (1 - c),
    pivot[2] + v[2] * c + kv[2] * s + k[2] * kdotv * (1 - c),
  ]
}

// ── File & Hashing Utilities ──────────────────────────────────────────────────

export function sha256Buffer(bytes) {
  return createHash('sha256').update(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)).digest('hex')
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath))
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, filePath)
}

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

// ── GLB Chunk Parsing, Paint Check-Coat Patching, and Triangle Reader ─────────

export function parseGlbChunks(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.byteLength < 20) throw new Error(`GLB truncated: ${buf.byteLength} bytes (need >= 20)`)
  const magic = buf.readUInt32LE(0)
  if (magic !== GLB_MAGIC) throw new Error(`Invalid GLB magic 0x${magic.toString(16)} (expected 0x${GLB_MAGIC.toString(16)})`)
  const version = buf.readUInt32LE(4)
  if (version !== GLB_VERSION) throw new Error(`Unsupported GLB version ${version} (expected 2)`)
  const totalLen = buf.readUInt32LE(8)
  if (totalLen !== buf.byteLength) {
    throw new Error(`GLB header byteLength (${totalLen}) does not match file size (${buf.byteLength})`)
  }
  const jsonLen = buf.readUInt32LE(12)
  const jsonType = buf.readUInt32LE(16)
  if (jsonType !== GLB_CHUNK_JSON || 20 + jsonLen > totalLen) {
    throw new Error(`Invalid GLB JSON chunk (type=0x${jsonType.toString(16)}, len=${jsonLen})`)
  }
  const gltf = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen))
  let bin = Buffer.alloc(0)
  const binHeaderOff = 20 + jsonLen
  if (binHeaderOff + 8 <= totalLen) {
    const binLen = buf.readUInt32LE(binHeaderOff)
    const binType = buf.readUInt32LE(binHeaderOff + 4)
    if (binType !== GLB_CHUNK_BIN || binHeaderOff + 8 + binLen > totalLen) {
      throw new Error(`Invalid GLB BIN chunk (type=0x${binType.toString(16)}, len=${binLen})`)
    }
    bin = buf.subarray(binHeaderOff + 8, binHeaderOff + 8 + binLen)
  }
  return { gltf, bin, byteLength: buf.byteLength }
}

export function packGlbChunks(gltf, binBytes) {
  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4
  const jsonChunkLen = jsonRaw.length + jsonPad
  const binBuf = Buffer.isBuffer(binBytes) ? binBytes : Buffer.from(binBytes)
  const binPad = (4 - (binBuf.byteLength % 4)) % 4
  const binChunkLen = binBuf.byteLength + binPad
  const hasBin = binBuf.byteLength > 0
  const totalLen = 12 + 8 + jsonChunkLen + (hasBin ? 8 + binChunkLen : 0)
  const out = Buffer.alloc(totalLen)
  out.writeUInt32LE(GLB_MAGIC, 0)
  out.writeUInt32LE(GLB_VERSION, 4)
  out.writeUInt32LE(totalLen, 8)
  let off = 12
  out.writeUInt32LE(jsonChunkLen, off); off += 4
  out.writeUInt32LE(GLB_CHUNK_JSON, off); off += 4
  jsonRaw.copy(out, off); off += jsonRaw.length
  for (let i = 0; i < jsonPad; i++) out[off++] = 0x20
  if (hasBin) {
    out.writeUInt32LE(binChunkLen, off); off += 4
    out.writeUInt32LE(GLB_CHUNK_BIN, off); off += 4
    binBuf.copy(out, off); off += binBuf.byteLength
  }
  return out
}

const PAINT_EXCLUDE_TOKENS = new Set([
  'glass', 'solar', 'windshield', 'windscreen', 'backlight', 'pane', 'window', 'frit', 'ceramic',
  'tire', 'tyre', 'rubber', 'weatherstrip', 'seal', 'gasket', 'chrome', 'nickel', 'alloy', 'forging',
  'brake', 'rotor', 'caliper', 'disc', 'lens', 'lamp', 'light', 'diode', 'led', 'optic', 'optics',
  'mirror', 'plastic', 'grille', 'grill', 'mesh', 'vent', 'liner', 'flocked', 'shut', 'carpet',
  'leather', 'cloth', 'alcantara', 'suede', 'seat', 'cabin', 'interior', 'dashboard', 'dash', 'pedal',
  'steering', 'steel', 'zinc', 'iron', 'graphite', 'basalt', 'obsidian', 'carbon', 'matte', 'satin',
  'badge', 'emblem', 'sign', 'decal', 'plate', 'exhaust', 'headliner',
])
const PAINT_INCLUDE_TOKENS = new Set([
  'paint', 'clearcoat', 'lacquer', 'enamel', 'urethane', 'body', 'shell', 'exterior', 'fender',
  'hood', 'bonnet', 'door', 'quarter', 'roof', 'bumper', 'argent', 'returns', 'metallic', 'pearl', 'coat',
])

function nameTokens(name) {
  return String(name ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

export function classifyPaintMaterials(gltf) {
  const mats = Array.isArray(gltf?.materials) ? gltf.materials : []
  const explicit = []
  const heuristic = []
  const fallback = []
  for (let i = 0; i < mats.length; i++) {
    const m = mats[i] ?? {}
    const tokens = nameTokens(m.name ?? `material_${i}`)
    const role = String(m.extras?.vwRole ?? m.extras?.role ?? '').toLowerCase()
    if (role === 'paint') {
      explicit.push(i)
      continue
    }
    if (role && role !== 'ordinary') continue
    const trans = Number(m.extensions?.KHR_materials_transmission?.transmissionFactor ?? 0)
    const alpha = m.alphaMode === 'BLEND' || (m.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1) < 0.99
    const emissive = (m.emissiveFactor ?? [0, 0, 0]).some((v) => v > 0.05) || Boolean(m.emissiveTexture)
    if (trans > 0.05 || alpha || emissive) continue
    if (tokens.some((tok) => PAINT_EXCLUDE_TOKENS.has(tok))) continue
    if (tokens.some((tok) => PAINT_INCLUDE_TOKENS.has(tok))) heuristic.push(i)
    else fallback.push(i)
  }
  if (explicit.length > 0) return explicit
  if (heuristic.length > 0) return heuristic
  return fallback
}

/**
 * Returns staged GLB bytes with exterior paint overridden to a high-gloss mirror or metallic silver
 * reflection check coat (leaving the binary geometry chunk byte-identical).
 */
export function patchGlbPaintCoat(glbBytes, paintMode = 'mirror') {
  if (!VALID_PAINTS.includes(paintMode)) {
    throw new Error(`Invalid --paint "${paintMode}". Expected one of: ${VALID_PAINTS.join(', ')}`)
  }
  const buf = Buffer.isBuffer(glbBytes) ? glbBytes : Buffer.from(glbBytes)
  if (paintMode === 'authored') {
    return { bytes: buf, patchedMaterials: [], sha256: sha256Buffer(buf) }
  }
  const { gltf, bin } = parseGlbChunks(buf)
  const targets = classifyPaintMaterials(gltf)
  if (targets.length === 0) {
    throw new Error(
      `Cannot apply "${paintMode}" check coat: 0 exterior paint materials matched in GLB ` +
      `(materials: ${(gltf.materials ?? []).map((m, i) => m?.name ?? `#${i}`).join(', ') || 'none'}). ` +
      `Use --paint authored or tag paint materials with extras.vwRole = "paint".`,
    )
  }
  const cloned = structuredClone(gltf)
  const exts = new Set(Array.isArray(cloned.extensionsUsed) ? cloned.extensionsUsed : [])
  exts.add('KHR_materials_clearcoat')
  cloned.extensionsUsed = [...exts]

  const coatSpec = paintMode === 'mirror'
    ? {
        baseColorFactor: [0.84, 0.86, 0.90, 1.0],
        metallicFactor: 0.98,
        roughnessFactor: 0.035,
        clearcoatFactor: 1.0,
        clearcoatRoughnessFactor: 0.02,
        stripTextures: true,
      }
    : {
        baseColorFactor: [0.68, 0.71, 0.75, 1.0],
        metallicFactor: 0.85,
        roughnessFactor: 0.16,
        clearcoatFactor: 1.0,
        clearcoatRoughnessFactor: 0.04,
        stripTextures: false,
      }

  const patchedMaterials = []
  for (const idx of targets) {
    const mat = cloned.materials[idx]
    patchedMaterials.push(mat.name ?? `material_${idx}`)
    const pbr = { ...(mat.pbrMetallicRoughness ?? {}) }
    pbr.baseColorFactor = [...coatSpec.baseColorFactor]
    pbr.metallicFactor = coatSpec.metallicFactor
    pbr.roughnessFactor = coatSpec.roughnessFactor
    if (coatSpec.stripTextures) {
      delete pbr.baseColorTexture
      delete pbr.metallicRoughnessTexture
      delete mat.normalTexture
    }
    mat.pbrMetallicRoughness = pbr
    mat.extensions = {
      ...(mat.extensions ?? {}),
      KHR_materials_clearcoat: {
        clearcoatFactor: coatSpec.clearcoatFactor,
        clearcoatRoughnessFactor: coatSpec.clearcoatRoughnessFactor,
      },
    }
    mat.extras = { ...(mat.extras ?? {}), vwRole: 'paint' }
  }
  const bytes = packGlbChunks(cloned, bin)
  return { bytes, patchedMaterials, sha256: sha256Buffer(bytes) }
}

/** Precomputes triangle edges, normal, and tight AABB for exact distance/intersection queries. */
export function makeTri(p, meta = null) {
  const e0 = sub3(p[1], p[0])
  const e1 = sub3(p[2], p[1])
  const e2 = sub3(p[0], p[2])
  const n = cross3(e0, sub3(p[2], p[0]))
  const n2 = dot3(n, n)
  const lo = [
    Math.min(p[0][0], p[1][0], p[2][0]),
    Math.min(p[0][1], p[1][1], p[2][1]),
    Math.min(p[0][2], p[1][2], p[2][2]),
  ]
  const hi = [
    Math.max(p[0][0], p[1][0], p[2][0]),
    Math.max(p[0][1], p[1][1], p[2][1]),
    Math.max(p[0][2], p[1][2], p[2][2]),
  ]
  return { p, edges: [e0, e1, e2], n, n2, lo, hi, ...(meta ?? {}) }
}

export function rotateTriAroundAxis(t, pivot, axis, angleRad) {
  if (Math.abs(angleRad) < 1e-12) return t
  return makeTri(
    [
      rotatePointAroundAxis(t.p[0], pivot, axis, angleRad),
      rotatePointAroundAxis(t.p[1], pivot, axis, angleRad),
      rotatePointAroundAxis(t.p[2], pivot, axis, angleRad),
    ],
    {
      nodeName: t.nodeName,
      nodePath: t.nodePath,
      meshName: t.meshName,
      materialName: t.materialName,
    },
  )
}

/** Pure Node/JS GLB triangle reader resolving full node hierarchy transforms into vehicle meters. */
export function readGlbTriangles(glbBytes) {
  const { gltf, bin } = parseGlbChunks(glbBytes)
  const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : []
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : []
  const materials = Array.isArray(gltf.materials) ? gltf.materials : []
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : []
  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : []
  const sceneIdx = gltf.scene ?? 0
  const scene = gltf.scenes?.[sceneIdx]
  if (!scene || !Array.isArray(scene.nodes)) {
    throw new Error(`GLB has no valid default scene (scene=${sceneIdx})`)
  }

  const readPositions = (accIdx) => {
    const acc = accessors[accIdx]
    if (!acc || acc.type !== 'VEC3' || acc.componentType !== 5126) {
      throw new Error(`Unsupported POSITION accessor ${accIdx} (expected float32 VEC3)`)
    }
    const bv = bufferViews[acc.bufferView]
    if (!bv) throw new Error(`Missing bufferView ${acc.bufferView} for POSITION accessor ${accIdx}`)
    const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const stride = bv.byteStride ?? 12
    const pts = new Array(acc.count)
    for (let i = 0; i < acc.count; i++) {
      const o = baseOff + i * stride
      pts[i] = [bin.readFloatLE(o), bin.readFloatLE(o + 4), bin.readFloatLE(o + 8)]
    }
    return pts
  }

  const readIndices = (accIdx, vertCount) => {
    if (accIdx === undefined || accIdx === null) {
      const seq = new Uint32Array(vertCount)
      for (let i = 0; i < vertCount; i++) seq[i] = i
      return seq
    }
    const acc = accessors[accIdx]
    if (!acc || acc.type !== 'SCALAR') throw new Error(`Unsupported indices accessor ${accIdx}`)
    const bv = bufferViews[acc.bufferView]
    if (!bv) throw new Error(`Missing bufferView ${acc.bufferView} for indices accessor ${accIdx}`)
    const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const compSize = acc.componentType === 5121 ? 1 : acc.componentType === 5123 ? 2 : acc.componentType === 5125 ? 4 : 0
    if (!compSize) throw new Error(`Unsupported index componentType ${acc.componentType}`)
    const stride = bv.byteStride ?? compSize
    const out = new Uint32Array(acc.count)
    for (let i = 0; i < acc.count; i++) {
      const o = baseOff + i * stride
      out[i] = compSize === 1 ? bin.readUInt8(o) : compSize === 2 ? bin.readUInt16LE(o) : bin.readUInt32LE(o)
    }
    return out
  }

  const triangles = []
  const nodesByName = new Map()
  const nodeNames = []
  const materialNames = materials.map((m, i) => String(m?.name ?? `material_${i}`))
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]

  const walk = (nodeIdx, parentMat, parentPath) => {
    const n = nodes[nodeIdx]
    if (!n) return
    const nodeName = String(n.name ?? `node_${nodeIdx}`)
    const nodePath = parentPath ? `${parentPath}/${nodeName}` : nodeName
    const localMat = Array.isArray(n.matrix) && n.matrix.length === 16
      ? n.matrix
      : trsToMat4(n.translation, n.rotation, n.scale)
    const worldMat = mulMat4(parentMat, localMat)
    const worldOrigin = [worldMat[12], worldMat[13], worldMat[14]]
    nodeNames.push(nodeName)
    nodesByName.set(nodeName, {
      index: nodeIdx,
      name: nodeName,
      path: nodePath,
      worldMat,
      worldOrigin,
      extras: n.extras ?? null,
    })

    if (n.mesh !== undefined && meshes[n.mesh]) {
      const mesh = meshes[n.mesh]
      const meshName = String(mesh.name ?? nodeName)
      for (const prim of mesh.primitives ?? []) {
        if (prim.mode !== undefined && prim.mode !== 4) continue
        if (prim.attributes?.POSITION === undefined) continue
        const rawPts = readPositions(prim.attributes.POSITION)
        const worldPts = rawPts.map((pt) => {
          const wp = transformPoint(worldMat, pt)
          for (let d = 0; d < 3; d++) {
            if (wp[d] < lo[d]) lo[d] = wp[d]
            if (wp[d] > hi[d]) hi[d] = wp[d]
          }
          return wp
        })
        const idx = readIndices(prim.indices, worldPts.length)
        const materialName = prim.material !== undefined ? (materialNames[prim.material] ?? `material_${prim.material}`) : 'default'
        for (let i = 0; i + 2 < idx.length; i += 3) {
          triangles.push(
            makeTri(
              [worldPts[idx[i]], worldPts[idx[i + 1]], worldPts[idx[i + 2]]],
              { nodeName, nodePath, meshName, materialName },
            ),
          )
        }
      }
    }
    for (const child of n.children ?? []) walk(child, worldMat, nodePath)
  }

  for (const rootId of scene.nodes) walk(rootId, MAT4_ID, '')

  const bounds = Number.isFinite(lo[0])
    ? { min: lo, max: hi, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] }
    : { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] }

  return {
    gltf,
    triangles,
    nodesByName,
    nodeNames,
    materialNames,
    bounds,
  }
}

// ── Exact BVH & Triangle-Triangle Distance / Intersection Engine ──────────────

function pointInTriPlane(p, t) {
  for (let i = 0; i < 3; i++) {
    if (dot3(t.n, cross3(t.edges[i], sub3(p, t.p[i]))) < -1e-9 * t.n2) return false
  }
  return true
}

function faceDistanceSq(a, b, bestSq) {
  const d0 = dot3(b.n, sub3(a.p[0], b.p[0]))
  const d1 = dot3(b.n, sub3(a.p[1], b.p[0]))
  const d2 = dot3(b.n, sub3(a.p[2], b.p[0]))
  const d = [d0, d1, d2]
  for (let i = 0; i < 3; i++) {
    const x = d[i], y = d[(i + 1) % 3], p = a.p[i]
    if (x * y < 0) {
      const t = x / (x - y)
      const hit = [p[0] + a.edges[i][0] * t, p[1] + a.edges[i][1] * t, p[2] + a.edges[i][2] * t]
      if (pointInTriPlane(hit, b)) return 0
    }
    if (x * x < bestSq * b.n2 && pointInTriPlane(p, b)) {
      bestSq = (x * x) / b.n2
    }
  }
  return bestSq
}

/** Exact squared Euclidean distance between two 3D triangles (`0` when intersecting or touching). */
export function triTriDistanceSq(a, b, bestSq = Infinity) {
  if (a.n2 <= 1e-18 || b.n2 <= 1e-18) return bestSq
  bestSq = faceDistanceSq(a, b, bestSq)
  if (bestSq <= 0) return 0
  bestSq = faceDistanceSq(b, a, bestSq)
  if (bestSq <= 0) return 0
  for (let i = 0; i < 3; i++) {
    const u = a.edges[i]
    const A = dot3(u, u)
    if (A <= 1e-18) continue
    for (let j = 0; j < 3; j++) {
      const v = b.edges[j]
      const C = dot3(v, v)
      if (C <= 1e-18) continue
      const w = sub3(a.p[i], b.p[j])
      const B = dot3(u, v)
      const D = dot3(u, w)
      const E = dot3(v, w)
      const det = A * C - B * B
      let s = det > 1e-12 * A * C ? clamp01((B * E - C * D) / det) : 0
      const t = clamp01((B * s + E) / C)
      s = clamp01((B * t - D) / A)
      const dx = w[0] + s * u[0] - t * v[0]
      const dy = w[1] + s * u[1] - t * v[1]
      const dz = w[2] + s * u[2] - t * v[2]
      const sq = dx * dx + dy * dy + dz * dz
      if (sq < bestSq) bestSq = sq
    }
  }
  return bestSq
}

/** Exact squared distance from point `p` to triangle `t` (all 7 Voronoi regions). */
export function pointTriDistanceSq(p, t) {
  const a = t.p[0], b = t.p[1], c = t.p[2]
  const ab = sub3(b, a), ac = sub3(c, a), ap = sub3(p, a)
  const d1 = dot3(ab, ap), d2 = dot3(ac, ap)
  if (d1 <= 0 && d2 <= 0) return dot3(ap, ap)
  const bp = sub3(p, b)
  const d3 = dot3(ab, bp), d4 = dot3(ac, bp)
  if (d3 >= 0 && d4 <= d3) return dot3(bp, bp)
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    const q = add3(a, scale3(ab, v))
    const d = sub3(p, q)
    return dot3(d, d)
  }
  const cp = sub3(p, c)
  const d5 = dot3(ab, cp), d6 = dot3(ac, cp)
  if (d6 >= 0 && d5 <= d6) return dot3(cp, cp)
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    const q = add3(a, scale3(ac, w))
    const d = sub3(p, q)
    return dot3(d, d)
  }
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6))
    const q = add3(b, scale3(sub3(c, b), w))
    const d = sub3(p, q)
    return dot3(d, d)
  }
  const denom = 1 / (va + vb + vc)
  const v = vb * denom
  const w = vc * denom
  const q = add3(a, add3(scale3(ab, v), scale3(ac, w)))
  const d = sub3(p, q)
  return dot3(d, d)
}

/** Measures penetration depth (meters) across an intersecting triangle pair `(queryTri, targetTri)`. */
function pairPenetrationMeters(a, b) {
  let maxDepth = 0
  const measureSide = (triA, triB) => {
    const nLen = Math.sqrt(triB.n2)
    if (nLen <= 1e-12) return
    const ds = triA.p.map((v) => dot3(triB.n, sub3(v, triB.p[0])) / nLen)
    const minD = Math.min(...ds)
    const maxD = Math.max(...ds)
    if (minD < 0 && maxD > 0) {
      // Straddling opposite face plane: penetration depth is the smaller excursion past the plane.
      const depth = Math.min(-minD, maxD)
      if (depth > maxDepth) maxDepth = depth
    }
  }
  measureSide(a, b)
  measureSide(b, a)
  return maxDepth
}

function boxBoxDistSq(loA, hiA, loB, hiB) {
  let sq = 0
  for (let d = 0; d < 3; d++) {
    if (hiA[d] < loB[d]) { const e = loB[d] - hiA[d]; sq += e * e }
    else if (hiB[d] < loA[d]) { const e = loA[d] - hiB[d]; sq += e * e }
  }
  return sq
}

function pointBoxDistSq(p, lo, hi) {
  let sq = 0
  for (let d = 0; d < 3; d++) {
    if (p[d] < lo[d]) { const e = lo[d] - p[d]; sq += e * e }
    else if (p[d] > hi[d]) { const e = p[d] - hi[d]; sq += e * e }
  }
  return sq
}

/** Binary AABB BVH over triangle list for fast exact spatial queries. */
export function buildBvh(tris, maxLeaf = 8) {
  if (!tris.length) return null
  const build = (list) => {
    const lo = [Infinity, Infinity, Infinity]
    const hi = [-Infinity, -Infinity, -Infinity]
    for (const t of list) {
      for (let d = 0; d < 3; d++) {
        if (t.lo[d] < lo[d]) lo[d] = t.lo[d]
        if (t.hi[d] > hi[d]) hi[d] = t.hi[d]
      }
    }
    if (list.length <= maxLeaf) return { lo, hi, tris: list }
    const span = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]]
    const axis = span[0] >= span[1] && span[0] >= span[2] ? 0 : span[1] >= span[2] ? 1 : 2
    const sorted = [...list].sort((a, b) => (a.lo[axis] + a.hi[axis]) - (b.lo[axis] + b.hi[axis]))
    const mid = sorted.length >> 1
    return { lo, hi, left: build(sorted.slice(0, mid)), right: build(sorted.slice(mid)) }
  }
  return build(tris)
}

export function bvhPointMinDist(bvh, pt) {
  if (!bvh) return Infinity
  let bestSq = Infinity
  const visit = (node) => {
    if (!node || pointBoxDistSq(pt, node.lo, node.hi) >= bestSq) return
    if (node.tris) {
      for (const t of node.tris) {
        const sq = pointTriDistanceSq(pt, t)
        if (sq < bestSq) bestSq = sq
      }
      return
    }
    const dl = pointBoxDistSq(pt, node.left.lo, node.left.hi)
    const dr = pointBoxDistSq(pt, node.right.lo, node.right.hi)
    if (dl <= dr) { visit(node.left); visit(node.right) }
    else { visit(node.right); visit(node.left) }
  }
  visit(bvh)
  return Math.sqrt(bestSq)
}

/** Exact BVH mesh-vs-mesh distance & intersection check (returns meters + penetration count/depth). */
export function bvhMeshContact(bvh, queryTris) {
  if (!bvh || !queryTris.length) {
    return { minDistM: Infinity, hitPairs: 0, maxPenetrationM: 0, hitTargets: [] }
  }
  let bestSq = Infinity
  let hitPairs = 0
  let maxPenetrationM = 0
  const hitTargets = new Set()

  for (const q of queryTris) {
    const visit = (node) => {
      if (!node) return
      const lb = boxBoxDistSq(q.lo, q.hi, node.lo, node.hi)
      // Always visit overlapping boxes even after a hit so we capture full penetration depth!
      if (lb > 1e-12 && lb >= bestSq) return
      if (node.tris) {
        for (const t of node.tris) {
          const tlb = boxBoxDistSq(q.lo, q.hi, t.lo, t.hi)
          if (tlb > 1e-12 && tlb >= bestSq) continue
          const sq = triTriDistanceSq(q, t, Math.max(bestSq, 1e-10))
          if (sq < bestSq) bestSq = sq
          if (sq < 1e-11) {
            hitPairs++
            hitTargets.add(`${t.nodeName}/${t.materialName}`)
            const pen = pairPenetrationMeters(q, t)
            if (pen > maxPenetrationM) maxPenetrationM = pen
          }
        }
        return
      }
      const dl = boxBoxDistSq(q.lo, q.hi, node.left.lo, node.left.hi)
      const dr = boxBoxDistSq(q.lo, q.hi, node.right.lo, node.right.hi)
      if (dl <= dr) { visit(node.left); visit(node.right) }
      else { visit(node.right); visit(node.left) }
    }
    visit(bvh)
  }

  return {
    minDistM: hitPairs > 0 ? 0 : Math.sqrt(bestSq),
    hitPairs,
    maxPenetrationM,
    hitTargets: [...hitTargets],
  }
}

// ── Rig Spec Validation ───────────────────────────────────────────────────────

function normalizeSelector(sel, fallbackNode = null) {
  if (!sel && !fallbackNode) return null
  if (typeof sel === 'string') return { nodes: [sel], materials: [], nodePattern: null, materialPattern: null }
  const nodes = []
  if (typeof sel.node === 'string' && sel.node.trim()) nodes.push(sel.node.trim())
  if (Array.isArray(sel.nodes)) for (const s of sel.nodes) if (typeof s === 'string' && s.trim()) nodes.push(s.trim())
  if (Array.isArray(sel.rimNodes)) for (const s of sel.rimNodes) if (typeof s === 'string' && s.trim()) nodes.push(s.trim())
  if (typeof sel.rimNode === 'string' && sel.rimNode.trim()) nodes.push(sel.rimNode.trim())
  if (nodes.length === 0 && typeof fallbackNode === 'string' && fallbackNode.trim()) nodes.push(fallbackNode.trim())
  const materials = []
  if (typeof sel.material === 'string' && sel.material.trim()) materials.push(sel.material.trim())
  if (Array.isArray(sel.materials)) for (const s of sel.materials) if (typeof s === 'string' && s.trim()) materials.push(s.trim())
  if (Array.isArray(sel.rimMaterials)) for (const s of sel.rimMaterials) if (typeof s === 'string' && s.trim()) materials.push(s.trim())
  if (typeof sel.rimMaterial === 'string' && sel.rimMaterial.trim()) materials.push(sel.rimMaterial.trim())
  return {
    nodes: [...new Set(nodes)],
    materials: [...new Set(materials)],
    nodePattern: typeof sel.nodePattern === 'string' ? sel.nodePattern : null,
    materialPattern: typeof sel.materialPattern === 'string' ? sel.materialPattern : null,
    boxMeters: Array.isArray(sel.boxMeters) && sel.boxMeters.length === 2 ? sel.boxMeters : null,
  }
}

/** Validates a vehicle rig/delivery spec JSON before running driver-fit or SF verification. */
export function validateRigSpec(rawSpec, glbData = null) {
  const errors = []
  const warnings = []
  if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
    return { ok: false, errors: ['Rig spec must be a JSON object.'], warnings, normalized: null }
  }

  // 1. Axes check: vehicle coordinate frame must be explicit right-handed (+X forward, +Y up, +Z right).
  const axes = rawSpec.axes
  if (!axes || typeof axes !== 'object') {
    errors.push('Missing spec.axes: declare {"forward":"+X","up":"+Y","right":"+Z"} explicitly.')
  } else {
    if (axes.forward !== '+X' || axes.up !== '+Y' || axes.right !== '+Z') {
      errors.push(
        `Invalid spec.axes ${JSON.stringify(axes)}: Voxelwright sculpted GLBs require {"forward":"+X","up":"+Y","right":"+Z"}.`,
      )
    }
  }

  // 2. Driver seat/hip datum separate from animation origin.
  const driver = rawSpec.driver
  const seatHip = driver?.seatHip ?? rawSpec.seatHip ?? rawSpec.seat
  const animOrigin = driver?.animOrigin ?? driver?.origin
  if (!driver || typeof driver !== 'object') {
    errors.push('Missing spec.driver section.')
  } else {
    if (!isVec3(seatHip)) {
      errors.push('Missing or invalid spec.driver.seatHip (expected [x, y, z] meters for physical seat H-point).')
    }
    if (!isVec3(animOrigin)) {
      errors.push('Missing or invalid spec.driver.animOrigin (expected [x, y, z] meters for character animation root).')
    }
    if (isVec3(seatHip) && isVec3(animOrigin)) {
      const sep = dist3(seatHip, animOrigin)
      if (sep < 0.005 && !driver.allowCoincidentOrigin) {
        errors.push(
          `spec.driver.seatHip (${seatHip.join(',')}) and spec.driver.animOrigin (${animOrigin.join(',')}) are identical ` +
          `(${(sep * 1000).toFixed(1)} mm apart): seat/hip datum must be measured separately from character animation origin ` +
          `(set driver.allowCoincidentOrigin: true only if genuinely coincident).`,
        )
      }
    }
    const leftAnkle = driver.ankles?.left ?? (Array.isArray(driver.ankles) ? driver.ankles[0] : null)
    const rightAnkle = driver.ankles?.right ?? (Array.isArray(driver.ankles) ? driver.ankles[1] : null)
    if (!isVec3(leftAnkle) || !isVec3(rightAnkle)) {
      errors.push('Missing or invalid spec.driver.ankles (expected { left: [x,y,z], right: [x,y,z] } in meters).')
    }
    if (driver.eye !== undefined && !isVec3(driver.eye)) {
      errors.push('Invalid spec.driver.eye (expected [x, y, z] meters).')
    }
    if (driver.headTop !== undefined && !isVec3(driver.headTop)) {
      errors.push('Invalid spec.driver.headTop (expected [x, y, z] meters).')
    }
  }

  // 3. Steering leather centreline & pivot.
  const steering = rawSpec.steering
  if (!steering || typeof steering !== 'object') {
    errors.push('Missing spec.steering section (pivot, axis, radiusMeters, and rim mesh/material selector).')
  } else {
    if (!isVec3(steering.pivot)) errors.push('Missing or invalid spec.steering.pivot ([x, y, z] meters).')
    if (!isVec3(steering.axis) || len3(steering.axis) < 0.5) {
      errors.push('Missing or invalid spec.steering.axis (non-zero [x, y, z] unit column axis).')
    }
    const r = Number(steering.radiusMeters)
    if (!Number.isFinite(r) || r < 0.10 || r > 0.28) {
      errors.push(`Invalid spec.steering.radiusMeters (${steering.radiusMeters}): expected 0.10..0.28 m.`)
    }
    const rimSel = normalizeSelector(steering, steering.node ?? null)
    if (!rimSel || (rimSel.nodes.length === 0 && rimSel.materials.length === 0 && !rimSel.nodePattern && !rimSel.materialPattern)) {
      errors.push('Missing steering leather rim selector (set steering.node, steering.rimNodes, or steering.rimMaterials).')
    }
  }

  // 4. Final exported pedal meshes (accelerator & brake required).
  const pedals = rawSpec.pedals
  if (!pedals || typeof pedals !== 'object') {
    errors.push('Missing spec.pedals section (accelerator and brake entries with pivot, axis, maxTravelRad, and mesh selector).')
  } else {
    for (const key of ['accelerator', 'brake']) {
      const p = pedals[key]
      if (!p || typeof p !== 'object') {
        errors.push(`Missing spec.pedals.${key}.`)
        continue
      }
      if (!isVec3(p.pivot)) errors.push(`Missing or invalid spec.pedals.${key}.pivot ([x, y, z] meters).`)
      if (!isVec3(p.axis) || len3(p.axis) < 0.5) errors.push(`Missing or invalid spec.pedals.${key}.axis (non-zero [x, y, z]).`)
      const tr = Number(p.maxTravelRad)
      if (!Number.isFinite(tr) || tr <= 0 || tr > 1.2) {
        errors.push(`Invalid spec.pedals.${key}.maxTravelRad (${p.maxTravelRad}): expected (0, 1.2] radians.`)
      }
      const sel = normalizeSelector(p)
      if (!sel || (sel.nodes.length === 0 && sel.materials.length === 0 && !sel.nodePattern && !sel.materialPattern)) {
        errors.push(`Missing mesh selector on spec.pedals.${key} (set node, nodes, or materials).`)
      }
    }
  }

  // 5. Roof / headliner selector.
  const roof = rawSpec.roof
  if (!roof || typeof roof !== 'object') {
    errors.push('Missing spec.roof section (node, nodes, or materials selector for exported roof/headliner mesh).')
  } else {
    const rsel = normalizeSelector(roof)
    if (!rsel || (rsel.nodes.length === 0 && rsel.materials.length === 0 && !rsel.nodePattern && !rsel.materialPattern)) {
      errors.push('Missing mesh selector on spec.roof (set node, nodes, or materials).')
    }
  }

  // 6. Door pivots (FL & FR required).
  const doors = rawSpec.doors
  if (!doors || typeof doors !== 'object') {
    errors.push('Missing spec.doors section (fl and fr pivots/axes/openRadians).')
  } else {
    for (const [side, expectedZSign] of [['fl', -1], ['fr', 1]]) {
      const d = doors[side]
      if (!d || typeof d !== 'object') {
        errors.push(`Missing spec.doors.${side}.`)
        continue
      }
      if (!isVec3(d.pivot)) {
        errors.push(`Missing or invalid spec.doors.${side}.pivot.`)
      } else if (Math.sign(d.pivot[2]) !== expectedZSign) {
        errors.push(`spec.doors.${side}.pivot[2] (${d.pivot[2]}) has wrong lateral sign (expected ${expectedZSign < 0 ? '< 0 (left)' : '> 0 (right)'}).`)
      }
      if (!isVec3(d.axis) || len3(d.axis) < 0.5) errors.push(`Missing or invalid spec.doors.${side}.axis.`)
      const openRad = Number(d.openRadians)
      if (!Number.isFinite(openRad) || openRad < 0.2 || openRad > 1.65) {
        errors.push(`Invalid spec.doors.${side}.openRadians (${d.openRadians}): expected 0.2..1.65 rad.`)
      }
      if (glbData && d.node && !glbData.nodesByName.has(d.node)) {
        errors.push(`Door node "${d.node}" declared in spec.doors.${side}.node not found in exported GLB.`)
      }
    }
  }

  // 7. Wheel pivots (FL, FR, RL, RR required).
  const wheels = rawSpec.wheels
  if (!wheels || typeof wheels !== 'object') {
    errors.push('Missing spec.wheels section (fl, fr, rl, rr hubs/pivots and radiusMeters).')
  } else {
    const pivots = {}
    for (const [corner, expectedZSign] of [['fl', -1], ['fr', 1], ['rl', -1], ['rr', 1]]) {
      const w = wheels[corner]
      const piv = w?.pivot ?? w?.hub
      if (!w || typeof w !== 'object') {
        errors.push(`Missing spec.wheels.${corner}.`)
        continue
      }
      if (!isVec3(piv)) {
        errors.push(`Missing or invalid spec.wheels.${corner}.pivot.`)
      } else {
        pivots[corner] = piv
        if (Math.sign(piv[2]) !== expectedZSign) {
          errors.push(`spec.wheels.${corner}.pivot[2] (${piv[2]}) has wrong lateral sign (expected ${expectedZSign < 0 ? '< 0' : '> 0'}).`)
        }
      }
      const rad = Number(w.radiusMeters)
      if (!Number.isFinite(rad) || rad < 0.18 || rad > 0.65) {
        errors.push(`Invalid spec.wheels.${corner}.radiusMeters (${w.radiusMeters}): expected 0.18..0.65 m.`)
      }
      if (glbData && w.node && !glbData.nodesByName.has(w.node)) {
        errors.push(`Wheel node "${w.node}" declared in spec.wheels.${corner}.node not found in exported GLB.`)
      }
    }
    if (pivots.fl && pivots.fr && pivots.rl && pivots.rr) {
      const frontX = (pivots.fl[0] + pivots.fr[0]) * 0.5
      const rearX = (pivots.rl[0] + pivots.rr[0]) * 0.5
      if (frontX <= rearX + 1.0) {
        errors.push(`Invalid wheel pivots: front axle X (${frontX.toFixed(3)} m) must be > 1.0 m ahead of rear axle X (${rearX.toFixed(3)} m).`)
      }
      if (Math.abs(pivots.fl[2] + pivots.fr[2]) > 0.05) {
        warnings.push(`Front wheel track is asymmetric by ${(Math.abs(pivots.fl[2] + pivots.fr[2]) * 1000).toFixed(1)} mm.`)
      }
      if (Math.abs(pivots.rl[2] + pivots.rr[2]) > 0.05) {
        warnings.push(`Rear wheel track is asymmetric by ${(Math.abs(pivots.rl[2] + pivots.rr[2]) * 1000).toFixed(1)} mm.`)
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, normalized: null }
  }

  const leftAnkle = driver.ankles.left ?? driver.ankles[0]
  const rightAnkle = driver.ankles.right ?? driver.ankles[1]
  const thresholds = { ...DEFAULT_DRIVER_THRESHOLDS, ...(rawSpec.thresholds ?? {}) }
  const normalized = {
    id: String(rawSpec.id ?? 'sculpted_car'),
    axes: { ...axes },
    fit: typeof rawSpec.fit === 'number' && Number.isFinite(rawSpec.fit) && rawSpec.fit > 0 ? rawSpec.fit : 1,
    driver: {
      seatHip: [...seatHip],
      animOrigin: [...animOrigin],
      eye: isVec3(driver.eye) ? [...driver.eye] : [seatHip[0] - 0.14, seatHip[1] + 0.64, seatHip[2]],
      headTop: isVec3(driver.headTop)
        ? [...driver.headTop]
        : isVec3(driver.eye)
          ? [driver.eye[0], driver.eye[1] + 0.11, driver.eye[2]]
          : [seatHip[0] - 0.14, seatHip[1] + (Number(driver.seatedHeadHeightMeters) || 0.78), seatHip[2]],
      ankles: { left: [...leftAnkle], right: [...rightAnkle] },
      shoePitch: [
        Number(driver.shoePitch?.[0] ?? driver.shoePitch?.left ?? 0.35),
        Number(driver.shoePitch?.[1] ?? driver.shoePitch?.right ?? 0.35),
      ],
      shoeSizeMeters: isVec3(driver.shoeSizeMeters) ? [...driver.shoeSizeMeters] : [...DEFAULT_SHOE_SIZE_M],
      handOffsetMeters: isVec3(driver.handOffsetMeters) ? [...driver.handOffsetMeters] : [0, 0, 0],
      leftHandMeters: isVec3(driver.leftHandMeters) ? [...driver.leftHandMeters] : null,
      rightHandMeters: isVec3(driver.rightHandMeters) ? [...driver.rightHandMeters] : null,
      throttleFollowRad: Number(driver.throttleFollowRad ?? 0),
    },
    steering: {
      node: steering.node ?? null,
      pivot: [...steering.pivot],
      axis: unit3(steering.axis),
      radiusMeters: Number(steering.radiusMeters),
      gripOffsetMeters: Number(steering.gripOffsetMeters ?? 0),
      gripAngleRad: Number(steering.gripAngleRad ?? 0.25),
      checkTurnAngles: Array.isArray(steering.checkTurnAngles) && steering.checkTurnAngles.length
        ? steering.checkTurnAngles.map(Number)
        : [...DEFAULT_STEER_CHECK_ANGLES],
      selector: normalizeSelector(steering, steering.node ?? null),
    },
    pedals: {
      accelerator: {
        node: pedals.accelerator.node ?? null,
        pivot: [...pedals.accelerator.pivot],
        axis: unit3(pedals.accelerator.axis),
        maxTravelRad: Number(pedals.accelerator.maxTravelRad),
        strokes: Array.isArray(pedals.accelerator.strokes) && pedals.accelerator.strokes.length
          ? pedals.accelerator.strokes.map(Number)
          : [...DEFAULT_THROTTLE_STROKES],
        selector: normalizeSelector(pedals.accelerator),
      },
      brake: {
        node: pedals.brake.node ?? null,
        pivot: [...pedals.brake.pivot],
        axis: unit3(pedals.brake.axis),
        maxTravelRad: Number(pedals.brake.maxTravelRad),
        strokes: Array.isArray(pedals.brake.strokes) && pedals.brake.strokes.length
          ? pedals.brake.strokes.map(Number)
          : [...DEFAULT_BRAKE_STROKES],
        selector: normalizeSelector(pedals.brake),
      },
      footrest: pedals.footrest ? { selector: normalizeSelector(pedals.footrest) } : null,
    },
    roof: {
      selector: normalizeSelector(roof),
    },
    doors: {
      fl: { node: doors.fl.node ?? 'Door_FL', pivot: [...doors.fl.pivot], axis: unit3(doors.fl.axis), openRadians: Number(doors.fl.openRadians) },
      fr: { node: doors.fr.node ?? 'Door_FR', pivot: [...doors.fr.pivot], axis: unit3(doors.fr.axis), openRadians: Number(doors.fr.openRadians) },
    },
    wheels: {
      fl: { node: wheels.fl.node ?? 'Wheel_FL', pivot: [...(wheels.fl.pivot ?? wheels.fl.hub)], radiusMeters: Number(wheels.fl.radiusMeters) },
      fr: { node: wheels.fr.node ?? 'Wheel_FR', pivot: [...(wheels.fr.pivot ?? wheels.fr.hub)], radiusMeters: Number(wheels.fr.radiusMeters) },
      rl: { node: wheels.rl.node ?? 'Wheel_RL', pivot: [...(wheels.rl.pivot ?? wheels.rl.hub)], radiusMeters: Number(wheels.rl.radiusMeters) },
      rr: { node: wheels.rr.node ?? 'Wheel_RR', pivot: [...(wheels.rr.pivot ?? wheels.rr.hub)], radiusMeters: Number(wheels.rr.radiusMeters) },
    },
    thresholds,
  }
  return { ok: true, errors, warnings, normalized }
}

// ── Driver-vs-Exported-GLB-Triangle Fit Checker ───────────────────────────────

function matchTriangles(triangles, selector) {
  if (!selector) return []
  const nodeSet = new Set(selector.nodes)
  const matSet = new Set(selector.materials)
  const nodeRe = selector.nodePattern ? new RegExp(selector.nodePattern) : null
  const matRe = selector.materialPattern ? new RegExp(selector.materialPattern) : null
  const box = selector.boxMeters

  return triangles.filter((t) => {
    if (nodeSet.size > 0 || nodeRe) {
      const pathParts = t.nodePath.split('/')
      const nodeOk =
        nodeSet.has(t.nodeName) ||
        nodeSet.has(t.meshName) ||
        pathParts.some((seg) => nodeSet.has(seg)) ||
        (nodeRe && (nodeRe.test(t.nodeName) || nodeRe.test(t.nodePath)))
      if (!nodeOk) return false
    }
    if (matSet.size > 0 || matRe) {
      const matOk = matSet.has(t.materialName) || (matRe && matRe.test(t.materialName))
      if (!matOk) return false
    }
    if (box) {
      const [bLo, bHi] = box
      if (t.hi[0] < bLo[0] || t.lo[0] > bHi[0] || t.hi[1] < bLo[1] || t.lo[1] > bHi[1] || t.hi[2] < bLo[2] || t.lo[2] > bHi[2]) {
        return false
      }
    }
    return true
  })
}

/** Builds a closed 12-triangle oriented 3D box mesh (for shoes, hands, head crown). */
function buildBoxTris(center, halfExtents, rotAxis = [0, 0, 1], rotAngle = 0, pivot = center) {
  const [hx, hy, hz] = halfExtents
  const raw = [
    [center[0] - hx, center[1] - hy, center[2] - hz],
    [center[0] + hx, center[1] - hy, center[2] - hz],
    [center[0] + hx, center[1] + hy, center[2] - hz],
    [center[0] - hx, center[1] + hy, center[2] - hz],
    [center[0] - hx, center[1] - hy, center[2] + hz],
    [center[0] + hx, center[1] - hy, center[2] + hz],
    [center[0] + hx, center[1] + hy, center[2] + hz],
    [center[0] - hx, center[1] + hy, center[2] + hz],
  ]
  const v = Math.abs(rotAngle) > 1e-12
    ? raw.map((p) => rotatePointAroundAxis(p, pivot, rotAxis, rotAngle))
    : raw
  const faces = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [2, 3, 7], [2, 7, 6],
    [0, 4, 7], [0, 7, 3],
    [1, 2, 6], [1, 6, 5],
  ]
  return faces.map(([a, b, c]) => makeTri([v[a], v[b], v[c]]))
}

/**
 * Builds an articulated shoe mesh anchored at `ankle` (heel slightly behind/below ankle, toe forward along +X),
 * pitched around lateral +Z axis by `pitchRad`.
 */
export function buildDriverShoeMesh(ankle, pitchRad, sizeMeters = DEFAULT_SHOE_SIZE_M) {
  const [lenM, heightM, widthM] = sizeMeters
  // Heel sits ~60 mm behind ankle, toe extends forward ~215 mm ahead of ankle; sole sits ~75 mm below ankle.
  const center = [
    ankle[0] + (lenM * 0.5 - 0.06),
    ankle[1] - (0.075 - heightM * 0.5),
    ankle[2],
  ]
  return buildBoxTris(center, [lenM * 0.5, heightM * 0.5, widthM * 0.5], [0, 0, 1], pitchRad, ankle)
}

/** Computes canonical 9-and-3 steering grip targets in vehicle meters on the steering rim plane. */
export function steeringGripPoints(steering, steerAngleRad = 0) {
  const axis = unit3(steering.axis)
  // Build orthonormal basis (rightDir, upDir) in the steering wheel rim plane perpendicular to column `axis`.
  let refUp = [0, 1, 0]
  if (Math.abs(dot3(axis, refUp)) > 0.95) refUp = [1, 0, 0]
  let sideDir = unit3(cross3(axis, refUp))
  if (sideDir[2] < 0) sideDir = scale3(sideDir, -1) // +Z is vehicle right
  const upDir = unit3(cross3(sideDir, axis))
  const rimCenter = add3(steering.pivot, scale3(axis, steering.gripOffsetMeters))
  const r = steering.radiusMeters
  const a = steering.gripAngleRad
  const baseRight = add3(rimCenter, add3(scale3(sideDir, Math.cos(a) * r), scale3(upDir, Math.sin(a) * r)))
  const baseLeft = add3(rimCenter, add3(scale3(sideDir, -Math.cos(a) * r), scale3(upDir, Math.sin(a) * r)))
  return {
    left: rotatePointAroundAxis(baseLeft, steering.pivot, axis, steerAngleRad),
    right: rotatePointAroundAxis(baseRight, steering.pivot, axis, steerAngleRad),
  }
}

/**
 * Evaluates exact skinned/articulated driver geometry against exported GLB triangles.
 * Hard-fails if any required part (steering rim, accelerator, brake, roof) matches 0 triangles.
 */
export function runDriverFitCheck(glbBytes, rawSpec) {
  const glbData = readGlbTriangles(glbBytes)
  const specCheck = validateRigSpec(rawSpec, glbData)
  if (!specCheck.ok) {
    return {
      ok: false,
      specValid: false,
      specErrors: specCheck.errors,
      specWarnings: specCheck.warnings,
      matchedTriangles: { steeringRim: 0, accelerator: 0, brake: 0, roof: 0, footrest: 0 },
      metricsMm: null,
      poses: [],
      failures: specCheck.errors.map((message) => ({ code: 'SPEC_INVALID', message })),
    }
  }
  const spec = specCheck.normalized
  const th = spec.thresholds

  const rimTris = matchTriangles(glbData.triangles, spec.steering.selector)
  const accelTris = matchTriangles(glbData.triangles, spec.pedals.accelerator.selector)
  const brakeTris = matchTriangles(glbData.triangles, spec.pedals.brake.selector)
  const roofTris = matchTriangles(glbData.triangles, spec.roof.selector)
  const footrestTris = spec.pedals.footrest ? matchTriangles(glbData.triangles, spec.pedals.footrest.selector) : []

  const matchedTriangles = {
    steeringRim: rimTris.length,
    accelerator: accelTris.length,
    brake: brakeTris.length,
    roof: roofTris.length,
    footrest: footrestTris.length,
  }

  const failures = []
  const sampleNodes = [...new Set(glbData.nodeNames)].slice(0, 12).join(', ')
  const sampleMats = [...new Set(glbData.materialNames)].slice(0, 12).join(', ')
  const checkNonEmpty = (part, count, selector) => {
    if (count === 0) {
      failures.push({
        code: 'ZERO_TRIANGLES_MATCHED',
        part,
        selector,
        message:
          `Zero GLB triangles matched for "${part}" (selector=${JSON.stringify(selector)}). ` +
          `Exported GLB nodes include [${sampleNodes}]; materials include [${sampleMats}]. ` +
          `Fix the rig spec selector or export the missing "${part}" geometry.`,
      })
    }
  }
  checkNonEmpty('steeringRim', rimTris.length, spec.steering.selector)
  checkNonEmpty('accelerator', accelTris.length, spec.pedals.accelerator.selector)
  checkNonEmpty('brake', brakeTris.length, spec.pedals.brake.selector)
  checkNonEmpty('roof', roofTris.length, spec.roof.selector)
  if (spec.pedals.footrest) checkNonEmpty('footrest', footrestTris.length, spec.pedals.footrest.selector)

  if (failures.length > 0) {
    return {
      ok: false,
      specValid: true,
      specErrors: [],
      specWarnings: specCheck.warnings,
      matchedTriangles,
      metricsMm: null,
      poses: [],
      failures,
    }
  }

  const poses = []

  // 1. Steering hand-to-rim distance across steering angles (actual rotated rim triangles).
  let leftHandMaxMm = 0
  let rightHandMaxMm = 0
  const handHalf = [0.022, 0.022, 0.022]
  for (const steerAngle of spec.steering.checkTurnAngles) {
    const rotatedRim = rimTris.map((t) => rotateTriAroundAxis(t, spec.steering.pivot, spec.steering.axis, steerAngle))
    const rimBvh = buildBvh(rotatedRim)
    const computedGrips = steeringGripPoints(spec.steering, steerAngle)
    const leftCenter = spec.driver.leftHandMeters
      ? rotatePointAroundAxis(spec.driver.leftHandMeters, spec.steering.pivot, spec.steering.axis, steerAngle)
      : add3(computedGrips.left, spec.driver.handOffsetMeters)
    const rightCenter = spec.driver.rightHandMeters
      ? rotatePointAroundAxis(spec.driver.rightHandMeters, spec.steering.pivot, spec.steering.axis, steerAngle)
      : add3(computedGrips.right, spec.driver.handOffsetMeters)
    const leftDistMm = bvhMeshContact(rimBvh, buildBoxTris(leftCenter, handHalf)).minDistM * 1000
    const rightDistMm = bvhMeshContact(rimBvh, buildBoxTris(rightCenter, handHalf)).minDistM * 1000
    if (leftDistMm > leftHandMaxMm) leftHandMaxMm = leftDistMm
    if (rightDistMm > rightHandMaxMm) rightHandMaxMm = rightDistMm
    poses.push({
      kind: 'steering',
      steerAngleRad: steerAngle,
      leftHandToRimMm: Number(leftDistMm.toFixed(3)),
      rightHandToRimMm: Number(rightDistMm.toFixed(3)),
    })
    if (leftDistMm > th.maxHandToRimMm) {
      failures.push({
        code: 'HAND_OFF_RIM',
        side: 'left',
        steerAngleRad: steerAngle,
        distanceMm: Number(leftDistMm.toFixed(3)),
        limitMm: th.maxHandToRimMm,
        message: `Left hand is ${leftDistMm.toFixed(2)} mm from steering rim at ${steerAngle.toFixed(2)} rad (limit <= ${th.maxHandToRimMm} mm).`,
      })
    }
    if (rightDistMm > th.maxHandToRimMm) {
      failures.push({
        code: 'HAND_OFF_RIM',
        side: 'right',
        steerAngleRad: steerAngle,
        distanceMm: Number(rightDistMm.toFixed(3)),
        limitMm: th.maxHandToRimMm,
        message: `Right hand is ${rightDistMm.toFixed(2)} mm from steering rim at ${steerAngle.toFixed(2)} rad (limit <= ${th.maxHandToRimMm} mm).`,
      })
    }
  }

  // 2. Shoe-to-pedal clearance & exact triangle-triangle penetration across rotated pedal strokes.
  const leftShoe = buildDriverShoeMesh(spec.driver.ankles.left, spec.driver.shoePitch[0], spec.driver.shoeSizeMeters)
  let rightAccelMinMm = Infinity
  let rightAccelMaxMm = 0
  let rightAccelMaxPenMm = 0
  let shoeMaxPenMm = 0

  for (const stroke of spec.pedals.accelerator.strokes) {
    const angle = stroke * spec.pedals.accelerator.maxTravelRad
    const rotAccel = accelTris.map((t) => rotateTriAroundAxis(t, spec.pedals.accelerator.pivot, spec.pedals.accelerator.axis, angle))
    const accelBvh = buildBvh(rotAccel)
    const rightPitch = spec.driver.shoePitch[1] + stroke * spec.driver.throttleFollowRad
    const rightShoe = buildDriverShoeMesh(spec.driver.ankles.right, rightPitch, spec.driver.shoeSizeMeters)
    const rightRes = bvhMeshContact(accelBvh, rightShoe)
    const leftRes = bvhMeshContact(accelBvh, leftShoe)
    const rDistMm = rightRes.minDistM * 1000
    const rPenMm = rightRes.maxPenetrationM * 1000
    const lPenMm = leftRes.maxPenetrationM * 1000
    if (rDistMm < rightAccelMinMm) rightAccelMinMm = rDistMm
    if (rDistMm > rightAccelMaxMm) rightAccelMaxMm = rDistMm
    if (rPenMm > rightAccelMaxPenMm) rightAccelMaxPenMm = rPenMm
    shoeMaxPenMm = Math.max(shoeMaxPenMm, rPenMm, lPenMm)
    poses.push({
      kind: 'accelerator',
      stroke,
      pedalAngleRad: Number(angle.toFixed(4)),
      rightClearanceMm: Number(rDistMm.toFixed(3)),
      rightHitPairs: rightRes.hitPairs,
      rightPenetrationMm: Number(rPenMm.toFixed(3)),
      leftHitPairs: leftRes.hitPairs,
      leftPenetrationMm: Number(lPenMm.toFixed(3)),
    })
    if (rightRes.hitPairs > 0 || rDistMm < th.minPedalClearanceMm) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'right',
        pedal: 'accelerator',
        stroke,
        hitPairs: rightRes.hitPairs,
        penetrationMm: Number(rPenMm.toFixed(3)),
        clearanceMm: Number(rDistMm.toFixed(3)),
        message:
          `Right shoe intersects/clips rotated accelerator pedal at stroke=${stroke} ` +
          `(hitPairs=${rightRes.hitPairs}, penetration=${rPenMm.toFixed(2)} mm, clearance=${rDistMm.toFixed(2)} mm < ${th.minPedalClearanceMm} mm).`,
      })
    }
    if (leftRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'left',
        pedal: 'accelerator',
        stroke,
        hitPairs: leftRes.hitPairs,
        penetrationMm: Number(lPenMm.toFixed(3)),
        message: `Left shoe intersects accelerator pedal at stroke=${stroke} (hitPairs=${leftRes.hitPairs}, penetration=${lPenMm.toFixed(2)} mm).`,
      })
    }
    if (stroke === 0 && rDistMm > th.maxPedalReachMm) {
      failures.push({
        code: 'SHOE_PEDAL_UNREACHABLE',
        side: 'right',
        pedal: 'accelerator',
        stroke,
        clearanceMm: Number(rDistMm.toFixed(3)),
        limitMm: th.maxPedalReachMm,
        message: `Right shoe at rest is ${rDistMm.toFixed(2)} mm away from accelerator pedal (limit <= ${th.maxPedalReachMm} mm).`,
      })
    }
  }

  let rightBrakeMinMm = Infinity
  let leftBrakeMinMm = Infinity
  const rightShoeRest = buildDriverShoeMesh(spec.driver.ankles.right, spec.driver.shoePitch[1], spec.driver.shoeSizeMeters)
  for (const stroke of spec.pedals.brake.strokes) {
    const angle = stroke * spec.pedals.brake.maxTravelRad
    const rotBrake = brakeTris.map((t) => rotateTriAroundAxis(t, spec.pedals.brake.pivot, spec.pedals.brake.axis, angle))
    const brakeBvh = buildBvh(rotBrake)
    const rRes = bvhMeshContact(brakeBvh, rightShoeRest)
    const lRes = bvhMeshContact(brakeBvh, leftShoe)
    const rDistMm = rRes.minDistM * 1000
    const lDistMm = lRes.minDistM * 1000
    const rPenMm = rRes.maxPenetrationM * 1000
    const lPenMm = lRes.maxPenetrationM * 1000
    if (rDistMm < rightBrakeMinMm) rightBrakeMinMm = rDistMm
    if (lDistMm < leftBrakeMinMm) leftBrakeMinMm = lDistMm
    shoeMaxPenMm = Math.max(shoeMaxPenMm, rPenMm, lPenMm)
    poses.push({
      kind: 'brake',
      stroke,
      pedalAngleRad: Number(angle.toFixed(4)),
      rightClearanceMm: Number(rDistMm.toFixed(3)),
      rightHitPairs: rRes.hitPairs,
      rightPenetrationMm: Number(rPenMm.toFixed(3)),
      leftClearanceMm: Number(lDistMm.toFixed(3)),
      leftHitPairs: lRes.hitPairs,
      leftPenetrationMm: Number(lPenMm.toFixed(3)),
    })
    if (rRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'right',
        pedal: 'brake',
        stroke,
        hitPairs: rRes.hitPairs,
        penetrationMm: Number(rPenMm.toFixed(3)),
        message: `Right shoe intersects brake pedal at stroke=${stroke} (hitPairs=${rRes.hitPairs}, penetration=${rPenMm.toFixed(2)} mm).`,
      })
    }
    if (lRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'left',
        pedal: 'brake',
        stroke,
        hitPairs: lRes.hitPairs,
        penetrationMm: Number(lPenMm.toFixed(3)),
        message: `Left shoe intersects brake pedal at stroke=${stroke} (hitPairs=${lRes.hitPairs}, penetration=${lPenMm.toFixed(2)} mm).`,
      })
    }
  }

  if (footrestTris.length > 0) {
    const restBvh = buildBvh(footrestTris)
    const lRes = bvhMeshContact(restBvh, leftShoe)
    const lPenMm = lRes.maxPenetrationM * 1000
    shoeMaxPenMm = Math.max(shoeMaxPenMm, lPenMm)
    if (lRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_FOOTREST_PENETRATION',
        side: 'left',
        hitPairs: lRes.hitPairs,
        penetrationMm: Number(lPenMm.toFixed(3)),
        message: `Left shoe intersects footrest (hitPairs=${lRes.hitPairs}, penetration=${lPenMm.toFixed(2)} mm).`,
      })
    }
  }

  // 3. Head-to-roof clearance & intersection check against exported roof/headliner triangles.
  const roofBvh = buildBvh(roofTris)
  const headTop = spec.driver.headTop
  const headCenter = [headTop[0], headTop[1] - 0.085, headTop[2]]
  const headMesh = buildBoxTris(headCenter, [0.09, 0.085, 0.075])
  const headRes = bvhMeshContact(roofBvh, headMesh)
  const headCrownDistMm = bvhPointMinDist(roofBvh, headTop) * 1000
  // Vertical headroom above the head footprint (minimum roof Y among roof triangles overlapping head X/Z).
  let minRoofYAboveHead = Infinity
  for (const t of roofTris) {
    if (t.hi[0] < headTop[0] - 0.12 || t.lo[0] > headTop[0] + 0.12) continue
    if (t.hi[2] < headTop[2] - 0.12 || t.lo[2] > headTop[2] + 0.12) continue
    const triMinY = Math.min(t.p[0][1], t.p[1][1], t.p[2][1])
    if (triMinY < minRoofYAboveHead) minRoofYAboveHead = triMinY
  }
  const headVerticalMm = Number.isFinite(minRoofYAboveHead)
    ? (minRoofYAboveHead - headTop[1]) * 1000
    : headCrownDistMm

  poses.push({
    kind: 'headroom',
    headTopMeters: headTop,
    headToRoofDistMm: Number(headCrownDistMm.toFixed(3)),
    headToRoofVerticalMm: Number(headVerticalMm.toFixed(3)),
    headHitPairs: headRes.hitPairs,
  })

  if (headRes.hitPairs > 0 || headVerticalMm < th.minHeadroomMm || headCrownDistMm < th.minHeadroomMm) {
    failures.push({
      code: 'HEAD_ROOF_CLEARANCE',
      headToRoofDistMm: Number(headCrownDistMm.toFixed(3)),
      headToRoofVerticalMm: Number(headVerticalMm.toFixed(3)),
      hitPairs: headRes.hitPairs,
      limitMm: th.minHeadroomMm,
      message:
        `Insufficient head-to-roof clearance: vertical=${headVerticalMm.toFixed(2)} mm, ` +
        `3D=${headCrownDistMm.toFixed(2)} mm, hitPairs=${headRes.hitPairs} (require >= ${th.minHeadroomMm} mm and 0 hits).`,
    })
  }

  return {
    ok: failures.length === 0,
    specValid: true,
    specErrors: [],
    specWarnings: specCheck.warnings,
    matchedTriangles,
    metricsMm: {
      leftHandToRimMaxMm: Number(leftHandMaxMm.toFixed(3)),
      rightHandToRimMaxMm: Number(rightHandMaxMm.toFixed(3)),
      rightShoeToAcceleratorMinMm: Number(rightAccelMinMm.toFixed(3)),
      rightShoeToAcceleratorMaxMm: Number(rightAccelMaxMm.toFixed(3)),
      rightShoeToAcceleratorMaxPenetrationMm: Number(rightAccelMaxPenMm.toFixed(3)),
      rightShoeToBrakeMinMm: Number(rightBrakeMinMm.toFixed(3)),
      leftShoeToBrakeMinMm: Number(leftBrakeMinMm.toFixed(3)),
      shoeMaxPenetrationMm: Number(shoeMaxPenMm.toFixed(3)),
      headToRoofClearanceMm: Number(headCrownDistMm.toFixed(3)),
      headToRoofVerticalMm: Number(headVerticalMm.toFixed(3)),
    },
    poses,
    failures,
  }
}

// ── Package Resolution & Capture Plans ────────────────────────────────────────

export function resolveFullPackage(targetPath) {
  const abs = resolve(targetPath)
  if (!existsSync(abs)) throw new Error(`Package or GLB not found: ${abs}`)
  const st = statSync(abs)
  if (st.isFile()) {
    if (extname(abs).toLowerCase() !== '.glb') {
      throw new Error(`Expected a .glb file or sculpted package directory, got: ${abs}`)
    }
    const id = basename(abs, '.glb').replace(/_hi$/i, '').replace(/[^a-z0-9_-]/gi, '_') || 'sculpted_car'
    return { kind: 'glb', id, hiPath: abs, basePath: null, understructurePath: null, corePath: null }
  }
  const files = readdirSync(abs)
  const findFirst = (preds) => {
    for (const p of preds) {
      const hit = files.find(p)
      if (hit) return join(abs, hit)
    }
    return null
  }
  const hiPath = findFirst([
    (f) => /_hi\.glb$/i.test(f),
    (f) => /^L0\.glb$/i.test(f),
    (f) => /^car\.glb$/i.test(f),
    (f) => /\.glb$/i.test(f) && !/understructure|L[1-4]\.glb/i.test(f),
  ])
  if (!hiPath) {
    throw new Error(`No L0/hero .glb (*_hi.glb, L0.glb, or car.glb) found in directory: ${abs}`)
  }
  const basePath = findFirst([(f) => /_base\.vlod$/i.test(f), (f) => /\.vlod$/i.test(f)])
  const understructurePath = findFirst([(f) => /_understructure\.glb$/i.test(f), (f) => /^understructure\.glb$/i.test(f)])
  const id = basename(hiPath, '.glb').replace(/_hi$/i, '').replace(/[^a-z0-9_-]/gi, '_') || 'sculpted_car'
  const corePath = findFirst([(f) => f === `${id}.json`, (f) => f === 'car-core.json'])
  return { kind: 'dir', id, hiPath, basePath, understructurePath, corePath }
}

/** Builds deterministic camera & lighting shot plan for Gate 1 (exterior master review). */
export function buildGate1Plan(bounds, { paint = 'mirror' } = {}) {
  const L = Math.max(2.5, bounds?.size?.[0] || 4.7)
  const H = Math.max(1.0, bounds?.size?.[1] || 1.45)
  const W = Math.max(1.4, bounds?.size?.[2] || 2.0)
  const halfL = L * 0.5
  const halfW = W * 0.5
  return {
    mode: 'gate1',
    paint,
    shots: [
      {
        name: 'gate1-front34',
        file: 'gate1-front34.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [halfL + 3.1, H * 0.85, -(halfW + 2.6)],
        lookRel: [0.2, H * 0.44, 0],
        fov: 38,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-side-flank',
        file: 'gate1-side-flank.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [-0.25, H * 0.64, -(halfW + 3.6)],
        lookRel: [0.0, H * 0.45, -halfW * 0.4],
        fov: 50,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-rear34',
        file: 'gate1-rear34.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [-(halfL + 3.1), H * 0.88, -(halfW + 2.5)],
        lookRel: [-0.2, H * 0.45, 0],
        fov: 38,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-rear-shoulder',
        file: 'gate1-rear-shoulder.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [-(halfL + 1.85), H * 1.15, -(halfW + 1.45)],
        lookRel: [0.15, H * 0.50, -halfW * 0.35],
        fov: 36,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-swatch',
        file: 'gate1-swatch.png',
        env: 'podium',
        hour: 12.5,
        light: 'overcast',
        atRel: [halfL + 3.1, H * 0.85, -(halfW + 2.6)],
        lookRel: [0.1, H * 0.44, 0],
        fov: 38,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
    ],
  }
}

/** Builds deterministic camera & lighting shot plan for Full Verify (SF daylight + optional night). */
export function buildFullPlan(bounds, spec, { night = false } = {}) {
  const L = Math.max(2.5, bounds?.size?.[0] || 4.7)
  const H = Math.max(1.0, bounds?.size?.[1] || 1.45)
  const W = Math.max(1.4, bounds?.size?.[2] || 2.0)
  const halfL = L * 0.5
  const halfW = W * 0.5
  const eye = spec?.driver?.eye ?? [-0.15, H * 0.76, -0.38]
  const openRad = spec?.doors?.fl?.openRadians ?? 1.05
  const shots = [
    {
      name: 'tier-L0',
      file: 'tier-L0.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [halfL + 3.2, H * 0.85, -(halfW + 2.6)],
      lookRel: [0, H * 0.45, 0],
      fov: 38,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'detail-side',
      file: 'detail-side.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [0.0, H * 0.58, -(halfW + 3.5)],
      lookRel: [0.0, H * 0.44, -halfW * 0.4],
      fov: 46,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'detail-rear',
      file: 'detail-rear.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [-(halfL + 2.2), H * 0.72, -(halfW + 1.5)],
      lookRel: [-halfL * 0.75, H * 0.44, 0],
      fov: 38,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'cabin-driving',
      file: 'cabin-driving.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [eye[0] - 0.14, eye[1], eye[2]],
      lookRel: [eye[0] + 1.4, eye[1] - 0.16, eye[2] + 0.04],
      fov: 66,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'driver-door-full',
      file: 'driver-door-full.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [-0.55, H * 0.92, -(halfW + 2.35)],
      lookRel: [0.15, H * 0.46, -0.15],
      fov: 44,
      doors: [openRad, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'detail-window',
      file: 'detail-window.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [-0.15, H * 1.12, -(halfW + 1.05)],
      lookRel: [0.15, H * 0.48, 0.15],
      fov: 52,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
  ]
  if (night) {
    shots.push(
      {
        name: 'night-front',
        file: 'night-front.png',
        env: 'city',
        hour: 22.5,
        light: 'street-night',
        atRel: [halfL + 3.5, H * 0.82, -(halfW + 2.1)],
        lookRel: [0.5, H * 0.42, 0],
        fov: 42,
        doors: [0, 0],
        lamps: { head: 1.0, brake: 0, reverse: 0 },
      },
      {
        name: 'night-rear',
        file: 'night-rear.png',
        env: 'city',
        hour: 22.5,
        light: 'street-night',
        atRel: [-(halfL + 3.3), H * 0.82, -(halfW + 1.9)],
        lookRel: [-0.5, H * 0.42, 0],
        fov: 42,
        doors: [0, 0],
        lamps: { head: 0.6, brake: 1.0, reverse: 0 },
      },
      {
        name: 'night-cabin',
        file: 'night-cabin.png',
        env: 'city',
        hour: 22.5,
        light: 'street-night',
        atRel: [eye[0] - 0.14, eye[1], eye[2]],
        lookRel: [eye[0] + 1.4, eye[1] - 0.16, eye[2] + 0.04],
        fov: 66,
        doors: [0, 0],
        lamps: { head: 1.0, brake: 0, reverse: 0 },
      },
    )
  }
  return { mode: 'full', night, shots }
}

// ── Repo Workbench WebGPU Capture Driver (Zero Private Engine Forks) ──────────

function buildStageCore(bounds, name, spec = null) {
  const len = Math.max(24, Math.min(80, Math.round((bounds?.size?.[0] || 4.8) * 10)))
  const tall = Math.max(10, Math.min(36, Math.round((bounds?.size?.[1] || 1.5) * 10)))
  const wide = Math.max(14, Math.min(32, Math.round((bounds?.size?.[2] || 2.1) * 10)))
  const feet = [
    { at: [len * 0.22, 3, 2.5], reach: 6, steers: false, drives: true },
    { at: [len * 0.22, 3, wide - 2.5], reach: 6, steers: false, drives: true },
    { at: [len * 0.78, 3, 2.5], reach: 6, steers: true, drives: false },
    { at: [len * 0.78, 3, wide - 2.5], reach: 6, steers: true, drives: false },
  ]
  const seatM = spec?.driver?.seatHip
  const eyeM = spec?.driver?.eye
  const toCell = (v) => [len * 0.5 + v[0] * 10, Math.max(1, v[1] * 10), wide * 0.5 + v[2] * 10]
  return {
    name,
    controls: 'drive',
    size: [len, tall, wide],
    motor: { front: 0, grip: 1.3, power: 110, top: 480, steer: 0.56, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 420, feet },
    seats: [seatM ? toCell(seatM) : [len * 0.5, tall * 0.4, wide * 0.32]],
    eye: eyeM ? toCell(eyeM) : [len * 0.5, tall * 0.72, wide * 0.32],
    body: { palette: [8], runs: encodeUniformRuns(len * tall * wide) },
  }
}

async function callStudioJson(url, secret, body) {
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

async function invokeStudioTool(st, toolName, toolArgs = {}) {
  const res = await callStudioJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access: toolName.endsWith('_pick') || toolName.endsWith('_status') ? 'observe' : 'act',
    op: 'extensionTool',
    timeoutMs: 90_000,
    params: { name: toolName, args: toolArgs },
  })
  return res.result
}

async function invokeStudioOp(st, op, params = {}, access = 'observe') {
  const res = await callStudioJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access,
    op,
    timeoutMs: 90_000,
    params,
  })
  return res.result
}

async function startIsolatedWorkbench({ scratchDir, viewport = '1280,720' }) {
  const wbDir = join(scratchDir, 'assets')
  const statePath = join(scratchDir, 'daemon.json')
  const logPath = join(scratchDir, 'daemon.log')
  mkdirSync(wbDir, { recursive: true })
  const outFd = openSync(logPath, 'w')
  let child
  try {
    child = spawn(
      process.execPath,
      [
        WORKBENCH_SCRIPT,
        'serve',
        '--workbench-dir', wbDir,
        '--viewport', String(viewport),
        '--idle', '900',
        '--state', statePath,
      ],
      {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ['ignore', outFd, outFd],
      },
    )
  } finally {
    closeSync(outFd)
  }
  const waitMs = Number(process.env.VW_SF_VERIFY_START_MS ?? 120_000)
  const deadline = Date.now() + waitMs
  let exited = false
  child.once('exit', () => { exited = true })
  while (Date.now() < deadline && !exited) {
    if (existsSync(statePath)) {
      try {
        const st = JSON.parse(readFileSync(statePath, 'utf8'))
        if (st?.sessionId && st?.studioUrl) return { st, pid: child.pid, statePath, logPath, wbDir }
      } catch { /* still writing */ }
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  await stopStartedDaemon(child.pid, statePath)
  const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-1000) : ''
  throw new Error(
    `Isolated repo workbench failed to start within ${Math.round(waitMs / 1000)} s (log: ${logPath}).\n${tail}`,
  )
}

export function assertRepoRendererReady(engineRoot = ENGINE_ROOT) {
  const coreWasm = join(engineRoot, 'page', 'core.wasm')
  if (!existsSync(coreWasm)) {
    throw new Error(
      `Missing ${coreWasm}: the repo WebGPU renderer cannot boot without core.wasm. ` +
      `Build it once in this checkout with: npm --prefix engine run core`,
    )
  }
}

async function captureShotsInRepoRenderer({
  stagedGlbBytes,
  stagedGlbSha256,
  baseVlodPath = null,
  understructurePath = null,
  stageName,
  bounds,
  spec = null,
  fit = 1,
  shots,
  outDir,
  viewport = '1280,720',
}) {
  assertRepoRendererReady()
  const cacheBase = join(homedir(), '.cache', 'vw-sf-verify')
  mkdirSync(cacheBase, { recursive: true })
  const scratchDir = join(cacheBase, `run-${process.pid}-${randomBytes(4).toString('hex')}`)
  mkdirSync(scratchDir, { recursive: true })

  let daemon = null
  const frames = []
  let sessionErrors = {
    ok: true,
    pageErrors: 0,
    consoleErrors: 0,
    httpErrors: 0,
    gpuFaults: 0,
    failures: [],
  }

  try {
    daemon = await startIsolatedWorkbench({ scratchDir, viewport })
    const { st, wbDir } = daemon
    const sculptedDir = join(wbDir, 'sculpted')
    mkdirSync(sculptedDir, { recursive: true })

    const safeName = String(stageName).replace(/[^a-z0-9_-]/gi, '_').slice(0, 60) || 'sfverify_car'
    writeFileSync(join(sculptedDir, `${safeName}_hi.glb`), stagedGlbBytes)
    if (baseVlodPath && existsSync(baseVlodPath)) {
      copyFileSync(baseVlodPath, join(sculptedDir, `${safeName}_base.vlod`))
    }
    let underSha = null
    if (understructurePath && existsSync(understructurePath)) {
      const uBuf = readFileSync(understructurePath)
      underSha = sha256Buffer(uBuf)
      writeFileSync(join(sculptedDir, `${safeName}_understructure.glb`), uBuf)
    }

    const coreDoc = buildStageCore(bounds, safeName, spec)
    writeFileSync(join(wbDir, `${safeName}.json`), JSON.stringify(coreDoc))

    await invokeStudioTool(st, 'game_ext_workbench_load', {
      url: `/workbench/asset/${safeName}.json?t=${Date.now()}`,
      type: 'vehicle',
      id: safeName,
      hotSwap: false,
    })

    const sculptedParams = {
      on: true,
      name: safeName,
      base: `/workbench/asset/sculpted/${safeName}_base.vlod`,
      hi: `/workbench/asset/sculpted/${safeName}_hi.glb`,
      hiSha256: stagedGlbSha256,
      ...(underSha ? { understructure: `/workbench/asset/sculpted/${safeName}_understructure.glb`, understructureSha256: underSha } : {}),
      fit,
      reload: true,
    }
    await invokeStudioTool(st, 'game_ext_workbench_action', {
      action: 'setSculptedDisplay',
      params: sculptedParams,
    })
    const initialStatus = await invokeStudioTool(st, 'game_ext_workbench_status', {})
    if (initialStatus?.asset?.renderer !== 'sculpted') {
      throw new Error(`Expected sculpted renderer active, got: ${JSON.stringify(initialStatus?.asset)}`)
    }

    mkdirSync(outDir, { recursive: true })

    for (const shot of shots) {
      // Stage environment & lighting first so we read the active environment's car origin cleanly.
      const envStatus = await invokeStudioTool(st, 'game_ext_workbench_stage_shot', {
        env: shot.env,
        hour: shot.hour,
        light: shot.light,
      })
      const originCells = envStatus?.asset?.origin ?? initialStatus?.asset?.origin ?? [0, 0, 0]
      const boundsM = envStatus?.asset?.boundsM ?? bounds?.size ?? [4.8, 1.5, 2.0]
      const baseX = originCells[0] / 10
      const baseFloorY = originCells[1] / 10 - boundsM[1] * 0.5
      const baseZ = originCells[2] / 10

      const at = [baseX + shot.atRel[0], baseFloorY + shot.atRel[1], baseZ + shot.atRel[2]]
      const lookAt = [baseX + shot.lookRel[0], baseFloorY + shot.lookRel[1], baseZ + shot.lookRel[2]]

      await invokeStudioTool(st, 'game_ext_workbench_action', {
        action: 'setLamps',
        params: shot.lamps ?? { head: 0, brake: 0, reverse: 0 },
      })
      if (shot.doors) {
        const [left, right] = shot.doors
        if (left > 0 || right > 0) {
          await invokeStudioTool(st, 'game_ext_workbench_action', {
            action: 'setDoors',
            params: { left, right },
          })
        } else {
          // Reset doors cleanly (ignore false return on bare exterior GLBs without Door_FL/Door_FR bones).
          await invokeStudioTool(st, 'game_ext_workbench_action', {
            action: 'setDoors',
            params: { left: 0, right: 0 },
          }).catch(() => {})
        }
      }
      await invokeStudioTool(st, 'game_ext_workbench_stage_shot', {
        at,
        lookAt,
        fov: shot.fov,
      })

      const captureFrame = () => invokeStudioOp(st, 'frame', { mode: 'color' }, 'observe')
      const frame = await captureFrame().catch((err) => {
        if (err?.cause?.code !== 'UND_ERR_SOCKET') throw err
        return captureFrame()
      })
      const b64 = String(frame?.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
      if (!b64) throw new Error(`Empty frame returned for shot "${shot.name}"`)
      const pngBuf = Buffer.from(b64, 'base64')
      const luma = assertNonBlankFrame(pngBuf, { shotName: shot.name })
      const outPath = join(outDir, shot.file)
      writeFileSync(outPath, pngBuf)
      frames.push({
        name: shot.name,
        file: shot.file,
        path: outPath,
        width: frame.width,
        height: frame.height,
        bytes: pngBuf.byteLength,
        sha256: sha256Buffer(pngBuf),
        env: shot.env,
        hour: shot.hour,
        light: shot.light,
        luma,
      })
    }

    // Strict zero WebGPU/shader/console/page/HTTP error check.
    const assertRes = await invokeStudioOp(
      st,
      'assert',
      {
        noGpuFaults: true,
        noCriticalAnomalies: true,
        noPageErrors: true,
        noConsoleErrors: true,
        noHttpErrors: true,
      },
      'observe',
    )
    try {
      const checked = assertZeroSessionErrors(assertRes, `sf-verify:${stageName}`)
      sessionErrors = {
        ok: true,
        pageErrors: checked.pageErrors,
        consoleErrors: checked.consoleErrors,
        httpErrors: checked.httpErrors,
        gpuFaults: assertRes?.status?.gpuFaults?.length ?? 0,
        failures: [],
      }
    } catch (err) {
      const payload = err?.payload ?? {}
      const diag = payload.diagnostics ?? {}
      sessionErrors = {
        ok: false,
        pageErrors: diag.pageErrors ?? 0,
        consoleErrors: diag.consoleErrors ?? 0,
        httpErrors: diag.httpErrors ?? 0,
        gpuFaults: payload.gpuFaults?.length ?? 0,
        failures: payload.failures ?? [err.message],
      }
    }
  } finally {
    if (daemon) {
      await stopStartedDaemon(daemon.pid, daemon.statePath).catch(() => {})
    }
    rmSync(scratchDir, { recursive: true, force: true })
  }

  return { frames, sessionErrors }
}

// ── CLI Parsing & Heavy Queue Forwarding ──────────────────────────────────────

export function formatUsage() {
  return [
    'Usage: node engine/factory/sculpt/sf-verify.mjs <mode> [options]',
    '',
    'Modes:',
    '  --gate1 <exterior.glb> --out <dir> [--paint mirror|silver|authored]',
    '      Load a bare exterior master GLB in the repo SF/workbench renderer,',
    '      capture 4 SF daylight street frames + 1 neutral studio swatch frame,',
    '      and write gate1-report.json. Default --paint: mirror.',
    '',
    '  --full <package-dir-or-glb> --spec <rig.json> --out <dir> [--night] [--skip-gpu]',
    '      Validate rig spec, run exact GLB-triangle driver-fit checks (hard-failing',
    '      on zero matched triangles or pedal/roof collisions), capture SF verification',
    '      frames when GPU is enabled, and write sf-verify-report.json.',
    '',
    '  --check-driver [<glb-or-pkg>] --spec <rig.json> [--out <dir>]',
    '      Run offline rig spec + GLB-triangle driver-fit checks only (no GPU).',
    '',
    'Options:',
    '  --paint <mirror|silver|authored>   Exterior check coat (Gate 1 default: mirror)',
    '  --spec <rig.json>                  Rig/delivery JSON spec (required for --full / --check-driver)',
    '  --out <dir>                        Output directory for PNG frames and JSON report',
    '  --night                            Include SF night street + cabin lamp frames in --full',
    '  --skip-gpu                         Skip WebGPU browser captures in --full',
    '  --dry-run                          Validate inputs, compute hashes & capture plan without GPU',
    '  --no-queue                         Run directly without routing through node engine/heavy.mjs gpu',
    '  --viewport <W,H>                   Capture viewport size (default: 1280,720)',
    '  -h, --help                         Show this help text',
    '',
    'Exit codes: 0 = pass, 1 = verification/fit/WebGPU finding, 2 = usage or input error.',
  ].join('\n')
}

export function parseSfVerifyArgs(argv = process.argv.slice(2)) {
  const opts = {
    mode: null,
    gate1: null,
    full: null,
    checkDriver: false,
    checkDriverTarget: null,
    spec: null,
    out: null,
    paint: null,
    night: false,
    skipGpu: false,
    dryRun: false,
    noQueue: false,
    viewport: '1280,720',
    help: false,
  }
  const valueOf = (i, flagName) => {
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag ${flagName} requires a value. Run with --help for usage.`)
    }
    return next
  }
  const positionals = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { opts.help = true; continue }
    if (a === '--night') { opts.night = true; continue }
    if (a === '--skip-gpu') { opts.skipGpu = true; continue }
    if (a === '--dry-run') { opts.dryRun = true; continue }
    if (a === '--no-queue') { opts.noQueue = true; continue }
    if (a === '--check-driver') {
      opts.checkDriver = true
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) opts.checkDriverTarget = argv[++i]
      continue
    }
    if (a.startsWith('--gate1=')) { opts.gate1 = a.slice(8); continue }
    if (a === '--gate1') { opts.gate1 = valueOf(i++, '--gate1'); continue }
    if (a.startsWith('--full=')) { opts.full = a.slice(7); continue }
    if (a === '--full') { opts.full = valueOf(i++, '--full'); continue }
    if (a.startsWith('--spec=')) { opts.spec = a.slice(7); continue }
    if (a === '--spec') { opts.spec = valueOf(i++, '--spec'); continue }
    if (a.startsWith('--out=')) { opts.out = a.slice(6); continue }
    if (a === '--out') { opts.out = valueOf(i++, '--out'); continue }
    if (a.startsWith('--paint=')) { opts.paint = a.slice(8); continue }
    if (a === '--paint') { opts.paint = valueOf(i++, '--paint'); continue }
    if (a.startsWith('--viewport=')) { opts.viewport = a.slice(11); continue }
    if (a === '--viewport') { opts.viewport = valueOf(i++, '--viewport'); continue }
    if (a.startsWith('-')) throw new Error(`Unknown option "${a}". Run with --help for usage.`)
    positionals.push(a)
  }

  if (opts.help) return opts
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument(s): ${positionals.join(', ')}. Use --gate1, --full, or --check-driver.`)
  }
  if (opts.gate1 && opts.full) {
    throw new Error('Choose either --gate1 or --full, not both.')
  }
  if (opts.gate1) {
    opts.mode = 'gate1'
    opts.paint = opts.paint ?? 'mirror'
    if (!VALID_PAINTS.includes(opts.paint)) {
      throw new Error(`Invalid --paint "${opts.paint}". Expected one of: ${VALID_PAINTS.join(', ')}.`)
    }
    if (!opts.out && !opts.dryRun) {
      throw new Error('--gate1 requires --out <dir> (or pass --dry-run to inspect the plan without writing frames).')
    }
  } else if (opts.full) {
    opts.mode = 'full'
    opts.paint = opts.paint ?? 'authored'
    if (!VALID_PAINTS.includes(opts.paint)) {
      throw new Error(`Invalid --paint "${opts.paint}". Expected one of: ${VALID_PAINTS.join(', ')}.`)
    }
    if (!opts.spec) throw new Error('--full requires --spec <rig.json>.')
    if (!opts.out && !opts.dryRun && !opts.checkDriver) {
      throw new Error('--full requires --out <dir> (or pass --dry-run / --check-driver).')
    }
  } else if (opts.checkDriver) {
    opts.mode = 'check-driver'
    if (!opts.checkDriverTarget) throw new Error('--check-driver requires a <glb-or-pkg> path (or combine with --full <path>).')
    if (!opts.spec) throw new Error('--check-driver requires --spec <rig.json>.')
  } else {
    throw new Error('Specify a mode: --gate1 <exterior.glb>, --full <pkg-or-glb>, or --check-driver <glb-or-pkg>.')
  }

  const vpParts = String(opts.viewport).split(',').map(Number)
  if (vpParts.length !== 2 || vpParts.some((n) => !Number.isInteger(n) || n < 320 || n > 3840)) {
    throw new Error(`Invalid --viewport "${opts.viewport}". Expected W,H integers in 320..3840 (e.g. 1280,720).`)
  }
  return opts
}

export function shouldRouteThroughHeavyQueue(opts, env = process.env) {
  if (opts.noQueue || opts.dryRun || opts.skipGpu || opts.checkDriver) return false
  if (opts.mode !== 'gate1' && opts.mode !== 'full') return false
  if (env.ENGINE_TURN || env.VW_WORKBENCH_STATE || env.VW_IN_HEAVY_QUEUE === '1') return false
  return true
}

function forwardToHeavyQueue(rawArgv, mode) {
  const args = [
    HEAVY_SCRIPT,
    'gpu',
    '--label', `sf-verify-${mode}`,
    '--',
    process.execPath,
    fileURLToPath(import.meta.url),
    ...rawArgv,
    '--no-queue',
  ]
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, VW_IN_HEAVY_QUEUE: '1' },
  })
  return res.status ?? 1
}

// ── Mode Runners ──────────────────────────────────────────────────────────────

async function inspectGlbGeometry(glbBytes, name, tierKind = 'hero') {
  const info = inspectSculptedGlbFile(name, glbBytes)
  const manifest = getSculptedCarManifest(name) ?? defaultSculptedCarManifest(name, 1)
  const ab = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength)
  const decoded = await decodeSculptedGlb(ab, {
    materials: manifest.materials,
    rig: manifest.rig,
    display: manifest.display,
    tierKind,
    strictRig: false,
    expectedWheelbaseMeters: undefined,
  })
  const f32 = new Float32Array(decoded.geo)
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  const strideF32 = SCULPTED_VERTEX_STRIDE / 4
  for (let i = 0; i < decoded.info.vertices; i++) {
    const o = i * strideF32
    for (let d = 0; d < 3; d++) {
      const v = f32[o + d]
      if (v < lo[d]) lo[d] = v
      if (v > hi[d]) hi[d] = v
    }
  }
  return {
    fileSha256: info.sha256,
    bytes: glbBytes.byteLength,
    vertices: decoded.info.vertices,
    triangles: decoded.info.triangles,
    materials: decoded.info.materials,
    textures: decoded.info.textures,
    wheelbaseMeters: decoded.info.wheelbaseMeters,
    bounds: {
      min: lo.map((v) => Number(v.toFixed(4))),
      max: hi.map((v) => Number(v.toFixed(4))),
      size: hi.map((v, d) => Number((v - lo[d]).toFixed(4))),
    },
  }
}

export async function runGate1(opts) {
  const inputPath = resolve(opts.gate1)
  if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
    throw new Error(`Gate 1 input GLB not found: ${inputPath}`)
  }
  const rawBytes = readFileSync(inputPath)
  const inputSha256 = sha256Buffer(rawBytes)
  const baseName = basename(inputPath, extname(inputPath)).replace(/[^a-z0-9_-]/gi, '_') || 'gate1_car'
  const geom = await inspectGlbGeometry(rawBytes, baseName, 'coarse')
  const patched = patchGlbPaintCoat(rawBytes, opts.paint)
  const plan = buildGate1Plan(geom.bounds, { paint: opts.paint })

  const baseReport = {
    mode: 'gate1',
    dryRun: opts.dryRun,
    ok: true,
    paint: opts.paint,
    input: { path: inputPath, bytes: rawBytes.byteLength, sha256: inputSha256 },
    staged: {
      sha256: patched.sha256,
      bytes: patched.bytes.byteLength,
      patchedMaterials: patched.patchedMaterials,
    },
    geometry: geom,
    plan,
    frames: [],
    sessionErrors: null,
    findings: [],
    git: gitStamp(REPO_ROOT),
    timestamp: new Date().toISOString(),
  }

  if (opts.dryRun) {
    if (opts.out) writeJsonAtomic(join(resolve(opts.out), 'gate1-report.json'), baseReport)
    return baseReport
  }

  const outDir = resolve(opts.out)
  mkdirSync(outDir, { recursive: true })
  const stageName = `sfv_g1_${baseName}`.slice(0, 48)
  const { frames, sessionErrors } = await captureShotsInRepoRenderer({
    stagedGlbBytes: patched.bytes,
    stagedGlbSha256: patched.sha256,
    stageName,
    bounds: geom.bounds,
    fit: 1,
    shots: plan.shots,
    outDir,
    viewport: opts.viewport,
  })

  const findings = []
  if (frames.length !== plan.shots.length) {
    findings.push({ code: 'MISSING_FRAME', message: `Captured ${frames.length}/${plan.shots.length} Gate 1 frames.` })
  }
  if (!sessionErrors.ok) {
    for (const msg of sessionErrors.failures) findings.push({ code: 'WEBGPU_OR_CONSOLE_ERROR', message: msg })
  }

  const report = {
    ...baseReport,
    ok: findings.length === 0,
    frames,
    sessionErrors,
    findings,
  }
  writeJsonAtomic(join(outDir, 'gate1-report.json'), report)
  return report
}

export async function runFullVerify(opts) {
  const target = opts.mode === 'check-driver' ? opts.checkDriverTarget : opts.full
  const pkg = resolveFullPackage(target)
  const specPath = resolve(opts.spec)
  if (!existsSync(specPath) || !statSync(specPath).isFile()) {
    throw new Error(`Rig spec JSON not found: ${specPath}`)
  }
  const specBytes = readFileSync(specPath)
  const specSha256 = sha256Buffer(specBytes)
  const rawSpec = JSON.parse(specBytes.toString('utf8'))

  const hiBytes = readFileSync(pkg.hiPath)
  const hiSha256 = sha256Buffer(hiBytes)
  const geom = await inspectGlbGeometry(hiBytes, pkg.id, 'hero')

  let vlodInfo = null
  if (pkg.basePath) {
    const vlodBytes = readFileSync(pkg.basePath)
    vlodInfo = inspectVlodFile(basename(pkg.basePath), vlodBytes)
  }

  const driverFit = runDriverFitCheck(hiBytes, rawSpec)
  const normalizedSpec = validateRigSpec(rawSpec).normalized
  const plan = buildFullPlan(geom.bounds, normalizedSpec, { night: opts.night })
  const gpuRequested = opts.mode === 'full' && !opts.skipGpu && !opts.checkDriver && !opts.dryRun

  const findings = [...driverFit.failures]
  let frames = []
  let sessionErrors = null

  if (gpuRequested) {
    const outDir = resolve(opts.out)
    mkdirSync(outDir, { recursive: true })
    const patched = patchGlbPaintCoat(hiBytes, opts.paint ?? 'authored')
    const captureRes = await captureShotsInRepoRenderer({
      stagedGlbBytes: patched.bytes,
      stagedGlbSha256: patched.sha256,
      baseVlodPath: pkg.basePath,
      understructurePath: pkg.understructurePath,
      stageName: pkg.id,
      bounds: geom.bounds,
      spec: normalizedSpec,
      fit: normalizedSpec?.fit ?? 1,
      shots: plan.shots,
      outDir,
      viewport: opts.viewport,
    })
    frames = captureRes.frames
    sessionErrors = captureRes.sessionErrors
    if (frames.length !== plan.shots.length) {
      findings.push({ code: 'MISSING_FRAME', message: `Captured ${frames.length}/${plan.shots.length} SF verification frames.` })
    }
    if (!sessionErrors.ok) {
      for (const msg of sessionErrors.failures) findings.push({ code: 'WEBGPU_OR_CONSOLE_ERROR', message: msg })
    }
  }

  const report = {
    mode: opts.mode,
    dryRun: opts.dryRun,
    gpuExecuted: gpuRequested,
    ok: findings.length === 0,
    inputs: {
      hi: { path: pkg.hiPath, bytes: hiBytes.byteLength, sha256: hiSha256 },
      baseVlod: pkg.basePath ? { path: pkg.basePath, sha256: vlodInfo?.sha256 ?? null, tiers: vlodInfo?.tiers ?? [] } : null,
      understructure: pkg.understructurePath ? { path: pkg.understructurePath, sha256: sha256File(pkg.understructurePath) } : null,
      spec: { path: specPath, sha256: specSha256 },
    },
    geometry: geom,
    driverFit,
    plan,
    frames,
    sessionErrors,
    findings,
    git: gitStamp(REPO_ROOT),
    timestamp: new Date().toISOString(),
  }

  if (opts.out) {
    writeJsonAtomic(join(resolve(opts.out), 'sf-verify-report.json'), report)
  }
  return report
}

// ── Main Entrypoint ───────────────────────────────────────────────────────────

async function main() {
  const rawArgv = process.argv.slice(2)
  let opts
  try {
    opts = parseSfVerifyArgs(rawArgv)
  } catch (err) {
    console.error(`sf-verify error: ${err.message}`)
    process.exitCode = 2
    return
  }
  if (opts.help) {
    console.log(formatUsage())
    return
  }
  if (shouldRouteThroughHeavyQueue(opts)) {
    process.exitCode = forwardToHeavyQueue(rawArgv, opts.mode)
    return
  }

  const report = opts.mode === 'gate1'
    ? await runGate1(opts)
    : await runFullVerify(opts)

  console.log(JSON.stringify({
    mode: report.mode,
    ok: report.ok,
    dryRun: report.dryRun,
    frames: report.frames?.length ?? 0,
    findings: report.findings?.length ?? 0,
    ...(report.driverFit ? { driverFitOk: report.driverFit.ok, matchedTriangles: report.driverFit.matchedTriangles, metricsMm: report.driverFit.metricsMm } : {}),
    ...(opts.out ? { reportPath: join(resolve(opts.out), report.mode === 'gate1' ? 'gate1-report.json' : 'sf-verify-report.json') } : {}),
  }, null, 2))

  if (!report.ok) {
    for (const f of report.findings ?? []) {
      console.error(`FAIL [${f.code}]: ${f.message}`)
    }
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`sf-verify error: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 2
  })
}
