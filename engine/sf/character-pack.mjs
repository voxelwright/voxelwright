#!/usr/bin/env node
// Frictionless animated character importer & optimizer (`CHR1` pack builder).
//
// Takes any rigged, animated `.glb` (e.g. from Just Add Z, Mixamo, Tripo, or Blender) and turns it into a
// compact, game-ready `CHR1` binary pack normalized to Voxelwright's canonical character frame:
//   - Welds unindexed triangle soup & decimates with `meshoptimizer` to a game-weight triangle budget (default 16k)
//   - Generates MikkTSpace tangents (with Lengyel fallback)
//   - Auto-detects forward facing from the skeleton (rotates to -Z), scales to 1.76 m (17.6 cells), grounds feet at Y=0
//   - Strips horizontal root motion on locomotion clips when detected (opt-out: `--keep-root-motion`)
//   - Downscales oversized embedded textures via ImageMagick/ffmpeg when present (default 1024 px; normal maps stay PNG)
//   - Auto-discovers exports in `~/.local/share/just-add-z/exports` (`--latest` or Studio one-click import)
//
// Usage:
//   node engine/sf/character-pack.mjs <file.glb> [--name slug] [--tris 16000] [--height 1.76] [--tex 1024] [--face 0] [--ship]
//   node engine/sf/character-pack.mjs --latest [--name slug] [--tris 16000]
//   node engine/sf/character-pack.mjs --list

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MeshoptSimplifier } from 'meshoptimizer'
import {
  CHR_STATIC_FLOATS,
  DEFAULT_CHARACTER_HEIGHT_CELLS,
  computeCharacterNormalization,
  computeTangents,
  parseGlbCharacter,
  resolveClipAliases,
  writeCharacterPack,
} from '../page/character-format.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const SHIPPED_CHARACTERS_DIR = join(__dirname, 'characters')
export const LOCAL_CHARACTERS_DIR = process.env.VW_CHARACTERS_DIR
  ? resolve(process.env.VW_CHARACTERS_DIR)
  : join(homedir(), '.village', 'characters')
export const JUST_ADD_Z_EXPORTS_DIR = process.env.JUST_ADD_Z_EXPORTS
  ? resolve(process.env.JUST_ADD_Z_EXPORTS)
  : join(homedir(), '.local', 'share', 'just-add-z', 'exports')

const LOCOMOTION_SLOTS = new Set(['idle', 'walk', 'run', 'sprint', 'crouch', 'crouchWalk'])

export function slugifyCharacterName(raw) {
  const base = basename(String(raw || 'character'), extname(String(raw || ''))).toLowerCase()
  const slug = base
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'character'
}

/** Lists `.glb` exports currently sitting in Just Add Z's exports folder, newest first. */
export function listJustAddZExports(dir = JUST_ADD_Z_EXPORTS_DIR) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (!name.toLowerCase().endsWith('.glb')) continue
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (!st.isFile()) continue
    out.push({
      name,
      slug: slugifyCharacterName(name),
      path: full,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
    })
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out
}

function readManifestEntries(dir, scope) {
  if (!existsSync(dir)) return []
  const manifestPath = join(dir, 'manifest.json')
  const byFile = new Map()
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (Array.isArray(parsed?.characters)) {
        for (const c of parsed.characters) {
          if (c && typeof c.name === 'string' && typeof c.file === 'string') {
            byFile.set(c.file, { ...c, scope, path: join(dir, c.file) })
          }
        }
      }
    } catch { /* rebuild from directory entries */ }
  }
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.chr') && !file.endsWith('.glb')) continue
    const full = join(dir, file)
    let st
    try { st = statSync(full) } catch { continue }
    if (!st.isFile()) continue
    if (!byFile.has(file)) {
      const name = basename(file, extname(file))
      byFile.set(file, {
        name,
        file,
        url: `/characters/${file}`,
        bytes: st.size,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        scope,
        path: full,
      })
    } else {
      const existing = byFile.get(file)
      existing.bytes = st.size
      existing.url = `/characters/${file}`
    }
  }
  return [...byFile.values()].filter((c) => existsSync(c.path))
}

/** Lists all packed/ready characters (local `~/.village/characters` overlaid on shipped `engine/sf/characters`). */
export function listPackedCharacters({ localDir = LOCAL_CHARACTERS_DIR, shippedDir = SHIPPED_CHARACTERS_DIR } = {}) {
  const byName = new Map()
  for (const entry of readManifestEntries(shippedDir, 'shipped')) byName.set(entry.name, entry)
  for (const entry of readManifestEntries(localDir, 'local')) byName.set(entry.name, entry)
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

const manifestQueues = new Map()

function writeManifestSerialized(dir, entry) {
  const key = resolve(dir)
  const prev = manifestQueues.get(key) ?? Promise.resolve()
  const next = prev.then(() => {
    mkdirSync(dir, { recursive: true })
    const manifestPath = join(dir, 'manifest.json')
    let list = []
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
        if (Array.isArray(parsed?.characters)) list = parsed.characters
      } catch { list = [] }
    }
    list = list.filter((c) => c && c.name !== entry.name)
    list.push(entry)
    list.sort((a, b) => a.name.localeCompare(b.name))
    const tmp = `${manifestPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify({ version: 1, characters: list }, null, 2) + '\n')
    renameSync(tmp, manifestPath)
  })
  manifestQueues.set(key, next.catch(() => {}))
  return next
}

function finiteNum(raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

// ── Vertex welding (unindexed soup -> indexed mesh respecting UV & skin boundaries) ──

function weldPrimitive(staticVertices, skinJoints, skinWeights, indices, firstIndex, indexCount) {
  const vertMap = new Map()
  const keptVerts = []
  const outIdx = new Uint32Array(indexCount)
  const qPos = 1e4
  const qUv = 2e3

  for (let i = 0; i < indexCount; i++) {
    const src = indices[firstIndex + i]
    const so = src * CHR_STATIC_FLOATS
    const jo = src * 4
    const key =
      `${Math.round(staticVertices[so] * qPos)},${Math.round(staticVertices[so + 1] * qPos)},${Math.round(staticVertices[so + 2] * qPos)}|` +
      `${Math.round(staticVertices[so + 10] * qUv)},${Math.round(staticVertices[so + 11] * qUv)}|` +
      `${skinJoints[jo]},${skinJoints[jo + 1]}`
    let dst = vertMap.get(key)
    if (dst === undefined) {
      dst = keptVerts.length
      vertMap.set(key, dst)
      keptVerts.push(src)
    }
    outIdx[i] = dst
  }

  const vCount = keptVerts.length
  const pos = new Float32Array(vCount * 3)
  const nrm = new Float32Array(vCount * 3)
  const uv = new Float32Array(vCount * 2)
  const joints = new Uint16Array(vCount * 4)
  const weights = new Uint16Array(vCount * 4)
  for (let i = 0; i < vCount; i++) {
    const src = keptVerts[i]
    const so = src * CHR_STATIC_FLOATS
    const jo = src * 4
    pos[i * 3] = staticVertices[so]
    pos[i * 3 + 1] = staticVertices[so + 1]
    pos[i * 3 + 2] = staticVertices[so + 2]
    nrm[i * 3] = staticVertices[so + 3]
    nrm[i * 3 + 1] = staticVertices[so + 4]
    nrm[i * 3 + 2] = staticVertices[so + 5]
    uv[i * 2] = staticVertices[so + 10]
    uv[i * 2 + 1] = staticVertices[so + 11]
    joints[i * 4] = skinJoints[jo]
    joints[i * 4 + 1] = skinJoints[jo + 1]
    joints[i * 4 + 2] = skinJoints[jo + 2]
    joints[i * 4 + 3] = skinJoints[jo + 3]
    weights[i * 4] = skinWeights[jo]
    weights[i * 4 + 1] = skinWeights[jo + 1]
    weights[i * 4 + 2] = skinWeights[jo + 2]
    weights[i * 4 + 3] = skinWeights[jo + 3]
  }
  return { pos, nrm, uv, joints, weights, indices: outIdx, vCount }
}

async function decimatePrimitive(welded, targetTris) {
  await MeshoptSimplifier.ready
  const srcTris = Math.floor(welded.indices.length / 3)
  let indices = welded.indices

  if (targetTris > 0 && srcTris > targetTris) {
    const targetIndices = Math.max(12, Math.floor(targetTris) * 3)
    // Pack UVs + normals as vertex attributes so meshoptimizer preserves UV seams & shading creases
    const attrs = new Float32Array(welded.vCount * 5)
    for (let i = 0; i < welded.vCount; i++) {
      attrs[i * 5 + 0] = welded.uv[i * 2]
      attrs[i * 5 + 1] = welded.uv[i * 2 + 1]
      attrs[i * 5 + 2] = welded.nrm[i * 3]
      attrs[i * 5 + 3] = welded.nrm[i * 3 + 1]
      attrs[i * 5 + 4] = welded.nrm[i * 3 + 2]
    }
    const weights = [0.6, 0.6, 0.04, 0.04, 0.04]
    let [simplified] = MeshoptSimplifier.simplifyWithAttributes(
      indices, welded.pos, 3, attrs, 5, weights, null, targetIndices, 0.05, [],
    )
    if (simplified.length > targetIndices * 1.35) {
      ;[simplified] = MeshoptSimplifier.simplifyWithAttributes(
        indices, welded.pos, 3, attrs, 5, weights, null, targetIndices, 0.5, [],
      )
    }
    if (simplified.length > targetIndices * 1.5) {
      ;[simplified] = MeshoptSimplifier.simplify(
        indices, welded.pos, 3, targetIndices, 1.0, [],
      )
    }
    indices = Uint32Array.from(simplified)
  }

  // Compact surviving vertices so vertex buffers contain zero unused vertices
  const [remap, uniqueCount] = MeshoptSimplifier.compactMesh(indices)
  const pos = new Float32Array(uniqueCount * 3)
  const nrm = new Float32Array(uniqueCount * 3)
  const uv = new Float32Array(uniqueCount * 2)
  const joints = new Uint16Array(uniqueCount * 4)
  const weights = new Uint16Array(uniqueCount * 4)
  for (let old = 0; old < remap.length; old++) {
    const dst = remap[old]
    if (dst === 0xffffffff || dst >= uniqueCount) continue
    pos[dst * 3] = welded.pos[old * 3]
    pos[dst * 3 + 1] = welded.pos[old * 3 + 1]
    pos[dst * 3 + 2] = welded.pos[old * 3 + 2]
    nrm[dst * 3] = welded.nrm[old * 3]
    nrm[dst * 3 + 1] = welded.nrm[old * 3 + 1]
    nrm[dst * 3 + 2] = welded.nrm[old * 3 + 2]
    uv[dst * 2] = welded.uv[old * 2]
    uv[dst * 2 + 1] = welded.uv[old * 2 + 1]
    joints[dst * 4] = welded.joints[old * 4]
    joints[dst * 4 + 1] = welded.joints[old * 4 + 1]
    joints[dst * 4 + 2] = welded.joints[old * 4 + 2]
    joints[dst * 4 + 3] = welded.joints[old * 4 + 3]
    weights[dst * 4] = welded.weights[old * 4]
    weights[dst * 4 + 1] = welded.weights[old * 4 + 1]
    weights[dst * 4 + 2] = welded.weights[old * 4 + 2]
    weights[dst * 4 + 3] = welded.weights[old * 4 + 3]
  }
  const tan = await computeMikkTangents(pos, nrm, uv, indices)
  return { pos, nrm, tan, uv, joints, weights, indices, vCount: uniqueCount }
}

async function computeMikkTangents(pos, nrm, uv, indices) {
  try {
    const { isReady, generateTangents } = await import('mikktspace')
    await isReady
    const nIdx = indices.length
    const flatPos = new Float32Array(nIdx * 3)
    const flatNrm = new Float32Array(nIdx * 3)
    const flatUv = new Float32Array(nIdx * 2)
    for (let i = 0; i < nIdx; i++) {
      const v = indices[i]
      flatPos[i * 3] = pos[v * 3]; flatPos[i * 3 + 1] = pos[v * 3 + 1]; flatPos[i * 3 + 2] = pos[v * 3 + 2]
      flatNrm[i * 3] = nrm[v * 3]; flatNrm[i * 3 + 1] = nrm[v * 3 + 1]; flatNrm[i * 3 + 2] = nrm[v * 3 + 2]
      flatUv[i * 2] = uv[v * 2]; flatUv[i * 2 + 1] = uv[v * 2 + 1]
    }
    const cornerTan = generateTangents(flatPos, flatNrm, flatUv)
    const vCount = pos.length / 3
    const out = new Float32Array(vCount * 4)
    for (let i = 0; i < nIdx; i++) {
      const v = indices[i]
      const c = i * 4, o = v * 4
      out[o] += cornerTan[c]; out[o + 1] += cornerTan[c + 1]; out[o + 2] += cornerTan[c + 2]; out[o + 3] += cornerTan[c + 3]
    }
    for (let v = 0; v < vCount; v++) {
      const o = v * 4
      const l = Math.hypot(out[o], out[o + 1], out[o + 2])
      if (l > 1e-6) {
        out[o] /= l; out[o + 1] /= l; out[o + 2] /= l; out[o + 3] = out[o + 3] < 0 ? -1 : 1
      } else {
        out[o] = 1; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1
      }
    }
    return out
  } catch {
    return computeTangents(pos, nrm, uv, indices)
  }
}

// ── Optional root-motion stripping on locomotion clips ──

function stripLocomotionRootMotion(clips, aliases, hipsNode, rawHeight) {
  if (hipsNode < 0) return clips
  const locoClipIndices = new Set()
  for (const [slot, idx] of Object.entries(aliases)) {
    if (LOCOMOTION_SLOTS.has(slot) && idx !== undefined) locoClipIndices.add(idx)
  }
  const driftThreshold = Math.max(0.05, rawHeight * 0.12)
  return clips.map((clip, ci) => {
    if (!locoClipIndices.has(ci)) return clip
    let changed = false
    const channels = clip.channels.map((ch) => {
      if (ch.node !== hipsNode || ch.path !== 'translation' || ch.interpolation === 'CUBICSPLINE') return ch
      const v = ch.values
      if (v.length < 6) return ch
      const x0 = v[0], z0 = v[2]
      let maxDrift = 0
      for (let i = 0; i < v.length; i += 3) {
        const d = Math.hypot(v[i] - x0, v[i + 2] - z0)
        if (d > maxDrift) maxDrift = d
      }
      if (maxDrift <= driftThreshold) return ch
      changed = true
      const next = v.slice()
      for (let i = 0; i < next.length; i += 3) {
        next[i] = x0
        next[i + 2] = z0
      }
      return { ...ch, values: next }
    })
    return changed ? { ...clip, channels } : clip
  })
}

// ── Optional texture resizing / WebP encoding via ImageMagick (`magick`) ──

let hasMagickCache = null
function hasMagick() {
  if (hasMagickCache !== null) return hasMagickCache
  const r = spawnSync('magick', ['-version'], { stdio: 'ignore' })
  hasMagickCache = r.status === 0
  return hasMagickCache
}

function optimizeImages(images, materials, maxTexSize, warnings) {
  if (!maxTexSize || maxTexSize <= 0 || !images.length) return images
  if (!hasMagick()) {
    const msg = `ImageMagick ("magick") not found — skipped downscaling ${images.length} texture(s) to ${maxTexSize}px; packed textures may be oversized`
    console.warn(`[character-pack] WARNING: ${msg}`)
    warnings.push(msg)
    return images
  }
  const normalImageIndices = new Set(materials.map((m) => m.normalImage).filter((i) => i >= 0))
  const scratch = mkdtempSync(join(tmpdir(), 'vw-chr-tex-'))
  try {
    return images.map((img, i) => {
      if (!img.bytes.byteLength) return img
      const isNormal = normalImageIndices.has(i)
      const inExt = img.mimeType === 'image/jpeg' ? '.jpg' : img.mimeType === 'image/webp' ? '.webp' : '.png'
      const outExt = isNormal ? '.png' : '.webp'
      const outMime = isNormal ? 'image/png' : 'image/webp'
      const inPath = join(scratch, `in_${i}${inExt}`)
      const outPath = join(scratch, `out_${i}${outExt}`)
      writeFileSync(inPath, img.bytes)
      const args = [
        inPath,
        '-resize', `${maxTexSize}x${maxTexSize}>`,
        ...(isNormal ? ['-strip', 'PNG24:' + outPath] : ['-strip', '-quality', '90', outPath]),
      ]
      const res = spawnSync('magick', args, { stdio: 'ignore' })
      if (res.status !== 0 || !existsSync(outPath)) return img
      const encoded = readFileSync(outPath)
      const bytes = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength).slice()
      return { mimeType: outMime, bytes }
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Optimizes a raw `.glb` buffer (or file path) into a packed `CHR1` binary file on disk and updates `manifest.json`.
 */
export async function importCharacterGlb({
  glbPath,
  glbBytes,
  name,
  outDir = LOCAL_CHARACTERS_DIR,
  targetTris = 16000,
  heightM = DEFAULT_CHARACTER_HEIGHT_CELLS / 10,
  maxTexSize = 1024,
  faceOffsetDeg = 0,
  keepRootMotion = false,
}) {
  const t0 = performance.now()
  const warnings = []
  targetTris = Math.round(finiteNum(targetTris, 16000, 0, 500000))
  heightM = finiteNum(heightM, DEFAULT_CHARACTER_HEIGHT_CELLS / 10, 0.2, 20)
  maxTexSize = Math.round(finiteNum(maxTexSize, 1024, 0, 4096))
  faceOffsetDeg = finiteNum(faceOffsetDeg, 0, -360, 360)
  const rawBuf = glbBytes ? Buffer.from(glbBytes) : readFileSync(glbPath)
  const sourceLabel = glbPath ? basename(glbPath) : `${name || 'upload'}.glb`
  const slug = slugifyCharacterName(name || sourceLabel)
  const ab = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength)

  const parsed = parseGlbCharacter(ab, {
    name: slug,
    source: sourceLabel,
    targetHeightCells: heightM * 10,
    faceOffsetDeg,
  })

  // Distribute triangle budget proportionally across primitives
  const srcTotalTris = Math.max(1, parsed.triangleCount)
  const optimizedParts = []
  let totalVerts = 0
  let totalIndices = 0

  for (const prim of parsed.primitives) {
    const welded = weldPrimitive(
      parsed.staticVertices,
      parsed.skinJoints,
      parsed.skinWeights,
      parsed.indices,
      prim.firstIndex,
      prim.indexCount,
    )
    const primTris = Math.floor(prim.indexCount / 3)
    const primBudget = targetTris > 0 ? Math.max(100, Math.round((targetTris * primTris) / srcTotalTris)) : 0
    const opt = await decimatePrimitive(welded, primBudget)
    optimizedParts.push({ ...opt, materialIndex: prim.materialIndex })
    totalVerts += opt.vCount
    totalIndices += opt.indices.length
  }

  const staticVertices = new Float32Array(totalVerts * CHR_STATIC_FLOATS)
  const skinJoints = new Uint16Array(totalVerts * 4)
  const skinWeights = new Uint16Array(totalVerts * 4)
  const indices = new Uint32Array(totalIndices)
  const primitives = []

  let baseVert = 0
  let baseIdx = 0
  for (const part of optimizedParts) {
    for (let v = 0; v < part.vCount; v++) {
      const dst = (baseVert + v) * CHR_STATIC_FLOATS
      staticVertices[dst + 0] = part.pos[v * 3]
      staticVertices[dst + 1] = part.pos[v * 3 + 1]
      staticVertices[dst + 2] = part.pos[v * 3 + 2]
      staticVertices[dst + 3] = part.nrm[v * 3]
      staticVertices[dst + 4] = part.nrm[v * 3 + 1]
      staticVertices[dst + 5] = part.nrm[v * 3 + 2]
      staticVertices[dst + 6] = part.tan[v * 4]
      staticVertices[dst + 7] = part.tan[v * 4 + 1]
      staticVertices[dst + 8] = part.tan[v * 4 + 2]
      staticVertices[dst + 9] = part.tan[v * 4 + 3]
      staticVertices[dst + 10] = part.uv[v * 2]
      staticVertices[dst + 11] = part.uv[v * 2 + 1]
    }
    skinJoints.set(part.joints, baseVert * 4)
    skinWeights.set(part.weights, baseVert * 4)
    for (let i = 0; i < part.indices.length; i++) indices[baseIdx + i] = part.indices[i] + baseVert
    primitives.push({ firstIndex: baseIdx, indexCount: part.indices.length, materialIndex: part.materialIndex })
    baseVert += part.vCount
    baseIdx += part.indices.length
  }

  const { rootNorm, bounds } = computeCharacterNormalization(
    parsed.nodes,
    parsed.evalOrder,
    parsed.jointNodes,
    parsed.inverseBindMatrices,
    staticVertices,
    totalVerts,
    parsed.bindMeshMatrix,
    parsed.bones,
    { targetHeightCells: heightM * 10, faceOffsetDeg, clips: parsed.clips, clipAliases: parsed.clipAliases },
  )

  const rawHeight = parsed.bounds.heightCells / Math.max(1e-4, rootNorm[5])
  const clips = keepRootMotion
    ? parsed.clips
    : stripLocomotionRootMotion(parsed.clips, parsed.clipAliases, parsed.bones.hips, rawHeight)
  const images = optimizeImages(parsed.images, parsed.materials, maxTexSize, warnings)

  const asset = {
    ...parsed,
    name: slug,
    source: sourceLabel,
    staticVertices,
    skinJoints,
    skinWeights,
    indices,
    vertexCount: totalVerts,
    triangleCount: Math.floor(totalIndices / 3),
    primitives,
    images,
    rootNorm,
    bounds,
    clips,
    clipAliases: resolveClipAliases(clips),
  }

  const packed = writeCharacterPack(asset)
  mkdirSync(outDir, { recursive: true })
  const file = `${slug}.chr`
  const outPath = join(outDir, file)
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, packed)
  renameSync(tmpPath, outPath)

  const entry = {
    name: slug,
    file,
    url: `/characters/${file}`,
    source: sourceLabel,
    vertices: asset.vertexCount,
    triangles: asset.triangleCount,
    sourceTriangles: parsed.triangleCount,
    joints: asset.jointNodes.length,
    clips: asset.clips.map((c) => c.name),
    clipAliases: asset.clipAliases,
    heightM: +(asset.bounds.heightCells / 10).toFixed(2),
    bytes: packed.byteLength,
    sourceBytes: rawBuf.byteLength,
    updatedAt: new Date().toISOString(),
  }
  await writeManifestSerialized(outDir, entry)

  return {
    ...entry,
    outPath,
    warnings,
    ms: Math.round(performance.now() - t0),
  }
}

// ── CLI ──

async function main() {
  const argv = process.argv.slice(2)
  const has = (flag) => argv.includes(flag)
  const val = (flag, fallback) => {
    const i = argv.indexOf(flag)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
  }

  if (has('--help') || has('-h')) {
    console.log([
      'Usage:',
      '  npm --prefix engine run character -- <model.glb> [--name slug] [--tris 16000] [--height 1.76] [--tex 1024] [--face 0] [--ship]',
      '  npm --prefix engine run character -- --latest [--name slug] [--tris 16000]',
      '  npm --prefix engine run character -- --list',
      '',
      `Just Add Z exports: ${JUST_ADD_Z_EXPORTS_DIR}`,
      `Local characters:   ${LOCAL_CHARACTERS_DIR}`,
      `Shipped characters: ${SHIPPED_CHARACTERS_DIR}`,
    ].join('\n'))
    return
  }

  if (has('--list') || argv.length === 0) {
    const packed = listPackedCharacters()
    const exports = listJustAddZExports()
    console.log(`Imported characters (${packed.length}):`)
    for (const c of packed) {
      console.log(`  - ${c.name} [${c.scope}] ${(c.bytes / 1048576).toFixed(2)} MB` + (c.triangles ? ` (${c.triangles} tris, ${(c.clips || []).length} clips)` : '') + `  -> ?avatar=${c.name}&walk=1`)
    }
    console.log(`\nJust Add Z exports (${exports.length} in ${JUST_ADD_Z_EXPORTS_DIR}):`)
    for (const e of exports) {
      console.log(`  - ${e.name} (${(e.bytes / 1048576).toFixed(1)} MB) -> slug "${e.slug}"`)
    }
    if (exports.length && argv.length === 0) {
      console.log('\nImport newest export right away:\n  npm --prefix engine run character -- --latest')
    }
    return
  }

  let inputPath = argv.find((a) => !a.startsWith('-'))
  if (has('--latest')) {
    const exports = listJustAddZExports()
    if (!exports.length) throw new Error(`no .glb files found in ${JUST_ADD_Z_EXPORTS_DIR}`)
    inputPath = exports[0].path
  }
  if (!inputPath) throw new Error('missing input .glb path (or pass --latest / --list)')
  const resolved = resolve(inputPath)
  if (!existsSync(resolved)) throw new Error(`file not found: ${resolved}`)

  const parseCliNum = (flag, fallback) => {
    const raw = val(flag, undefined)
    if (raw === undefined) return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`invalid numeric value for ${flag}: "${raw}"`)
    return n
  }
  const res = await importCharacterGlb({
    glbPath: resolved,
    name: val('--name', undefined),
    outDir: has('--ship') ? SHIPPED_CHARACTERS_DIR : resolve(val('--out-dir', LOCAL_CHARACTERS_DIR)),
    targetTris: parseCliNum('--tris', 16000),
    heightM: parseCliNum('--height', 1.76),
    maxTexSize: parseCliNum('--tex', 1024),
    faceOffsetDeg: parseCliNum('--face', 0),
    keepRootMotion: has('--keep-root-motion'),
  })

  console.log(
    `Imported "${res.name}" in ${(res.ms / 1000).toFixed(2)}s:\n` +
    `  source:    ${res.source} (${(res.sourceBytes / 1048576).toFixed(1)} MB, ${res.sourceTriangles.toLocaleString()} tris)\n` +
    `  packed:    ${res.outPath} (${(res.bytes / 1048576).toFixed(2)} MB, ${res.triangles.toLocaleString()} tris, ${res.vertices.toLocaleString()} verts, ${res.joints} joints)\n` +
    `  clips:     ${res.clips.join(', ') || '(bind pose only)'}\n` +
    `  aliases:   ${Object.entries(res.clipAliases).map(([k, i]) => `${k}=${res.clips[i]}`).join(', ') || '(none)'}\n` +
    `  play URL:  ?avatar=${res.name}&walk=1`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1) })
}
