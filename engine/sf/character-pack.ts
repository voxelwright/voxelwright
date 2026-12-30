#!/usr/bin/env node
// Frictionless animated character importer & optimizer (`CHR1` pack builder).
//
// Takes any rigged, animated `.glb` (e.g. from Just Add Z, Mixamo, Tripo, or Blender) and turns it into a
// compact, game-ready `CHR1` binary pack normalized to Voxelwright's canonical character frame:
//   - Welds unindexed triangle soup & decimates with `meshoptimizer` to a game-weight triangle budget (default 16k)
//   - Facets (#1065, opt-in `--crease 20`): rebuilds normals from the decimated planes with hard edges sharper than the
//     crease and bakes the source's own shading into a normal map (character-facets.ts), so the Style C low-poly
//     planes read in light at a crowd budget instead of as smooth stock people
//   - Generates MikkTSpace tangents (with Lengyel fallback)
//   - Auto-detects forward facing from the skeleton (rotates to -Z), scales to 1.76 m (17.6 cells), grounds feet at Y=0
//   - Strips horizontal root motion on locomotion clips when detected (opt-out: `--keep-root-motion`)
//   - Downscales oversized embedded textures via ImageMagick/ffmpeg when present (default 1024 px; normal maps stay PNG)
//   - Auto-discovers exports in `~/.local/share/just-add-z/exports` (`--latest` or Studio one-click import)
//
// Usage:
//   node engine/sf/character-pack.ts <file.glb> [--name slug] [--tris 16000] [--height 1.76] [--tex 1024] [--base-tex 2048] [--face 0] [--crease 0] [--ship]
//   node engine/sf/character-pack.ts --latest [--name slug] [--tris 16000]
//   node engine/sf/character-pack.ts --list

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
  type CanonicalClipKey,
  type CharacterAsset,
  type CharacterClip,
  type CharacterImage,
  type CharacterMaterial,
} from '../page/character-format.ts'
import { bakeCharacterAo } from './character-ao.ts'
import type { FacetLook } from './character-facets.ts'
import type { Floats } from './shapes.ts'

/** What is known of any character file, also of one that no manifest names. */
export interface CharacterFile {
  /** The slug. */
  name: string
  file: string
  /** Where the page loads it from. */
  url: string
  bytes: number
  updatedAt: string
}
/** An entry of manifest.json beside the packs. */
export interface CharacterManifestEntry extends CharacterFile {
  /** The name of the file it was made from. */
  source: string
  vertices: number
  triangles: number
  joints: number
  clips: string[]
  clipAliases: CharacterAsset['clipAliases']
  heightM: number
  /** These two are from `importCharacterGlb`. */
  sourceTriangles?: number
  sourceBytes?: number
  /** How faceted the source is, where the facet stage ran. */
  sourceFacets?: FacetLook
  /** Triangles of the lighter levels (character-dress.ts). */
  levels?: number[]
}
/** `writeManifestSerialized` writes it. */
export interface CharacterManifest { version: number; characters: CharacterManifestEntry[] }

export type CharacterScope = 'shipped' | 'local'
/** A character that is there to be played: its manifest entry as far as it has one, and where it is on this machine. */
export interface ListedCharacter extends CharacterFile, Partial<Omit<CharacterManifestEntry, keyof CharacterFile>> { scope: CharacterScope; path: string }

/** One draw's vertices and triangles, a list for each thing a vertex has. `vCount` vertices. */
export interface SkinnedMesh {
  pos: Floats
  nrm: Floats
  uv: Floats
  /** Four a vertex, like `weights`, which are of 65535. */
  joints: Uint16Array<ArrayBuffer>
  weights: Uint16Array<ArrayBuffer>
  indices: Uint32Array<ArrayBuffer>
  vCount: number
}
/** A decimated draw. */
interface PackedPart extends SkinnedMesh { tan: Floats; materialIndex: number }

export interface CharacterImportOptions {
  /** The model: a file, or its bytes, which win. One of the two is needed. */
  glbPath?: string
  glbBytes?: Uint8Array
  name?: string
  outDir?: string
  /** 0 keeps every triangle. */
  targetTris?: number
  heightM?: number
  /** Pixels a side; 0 keeps the images as they are. */
  maxTexSize?: number
  /** For colour textures; `maxTexSize` when left out. */
  baseTexSize?: number
  /** Turns the character further after it was made to face forward. */
  faceOffsetDeg?: number
  keepRootMotion?: boolean
  /** Above 0 the facet stage runs. */
  facetCreaseDeg?: number
  /** The source's own normal maps. Kept unless the facet stage makes new ones. */
  keepNormalMaps?: boolean
}

const __dirname = dirname(fileURLToPath(import.meta.url))
export const SHIPPED_CHARACTERS_DIR = join(__dirname, 'characters')
export const LOCAL_CHARACTERS_DIR = process.env.VW_CHARACTERS_DIR
  ? resolve(process.env.VW_CHARACTERS_DIR)
  : join(homedir(), '.village', 'characters')
export const JUST_ADD_Z_EXPORTS_DIR = process.env.JUST_ADD_Z_EXPORTS
  ? resolve(process.env.JUST_ADD_Z_EXPORTS)
  : join(homedir(), '.local', 'share', 'just-add-z', 'exports')

/**
 * Style C characters are faceted low-poly (#1065): flat planes on clothes, caps and hands. With `--crease <deg>`
 * (20 is the value reviewed) normals split at every edge whose faces differ by more than that, shallower edges stay
 * smooth, and the source's own shading is baked into a normal map. Off by default: three cold reviews found the
 * baked packs closer to the sheets on trousers, sleeves and shirts but further on the elder's quilt and faces, which
 * follow the Tripo sources' own triangles (#1065), so the shipped roster keeps the smooth packs until the sources do.
 */
export const DEFAULT_FACET_CREASE_DEG = 0

const LOCOMOTION_SLOTS = new Set<string>(['idle', 'walk', 'stroll', 'run', 'sprint', 'crouch', 'crouchWalk'])

export function slugifyCharacterName(raw: string | undefined) {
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
  const out: { name: string; slug: string; path: string; bytes: number; mtimeMs: number }[] = []
  for (const name of readdirSync(dir)) {
    if (!name.toLowerCase().endsWith('.glb')) continue
    const full = join(dir, name)
    let st: import('node:fs').Stats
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

function readManifestEntries(dir: string, scope: CharacterScope): ListedCharacter[] {
  if (!existsSync(dir)) return []
  const manifestPath = join(dir, 'manifest.json')
  const byFile = new Map<string, ListedCharacter>()
  if (existsSync(manifestPath)) {
    try {
      const parsed: Partial<CharacterManifest> | null = JSON.parse(readFileSync(manifestPath, 'utf8'))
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
    let st: import('node:fs').Stats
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
      const existing = byFile.get(file)!
      existing.bytes = st.size
      existing.url = `/characters/${file}`
    }
  }
  return [...byFile.values()].filter((c) => existsSync(c.path))
}

/** Lists all packed/ready characters (local `~/.village/characters` overlaid on shipped `engine/sf/characters`). */
export function listPackedCharacters({ localDir = LOCAL_CHARACTERS_DIR, shippedDir = SHIPPED_CHARACTERS_DIR } = {}) {
  const byName = new Map<string, ListedCharacter>()
  for (const entry of readManifestEntries(shippedDir, 'shipped')) byName.set(entry.name, entry)
  for (const entry of readManifestEntries(localDir, 'local')) byName.set(entry.name, entry)
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

const manifestQueues = new Map<string, Promise<void>>()

/** Puts an entry in the folder's manifest.json in place of the one of that name, one write after another. */
export function writeManifestSerialized(dir: string, entry: CharacterManifestEntry) {
  const key = resolve(dir)
  const prev = manifestQueues.get(key) ?? Promise.resolve()
  const next = prev.then(() => {
    mkdirSync(dir, { recursive: true })
    const manifestPath = join(dir, 'manifest.json')
    let list: CharacterManifestEntry[] = []
    if (existsSync(manifestPath)) {
      try {
        const parsed: Partial<CharacterManifest> | null = JSON.parse(readFileSync(manifestPath, 'utf8'))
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

function finiteNum(raw: number | undefined, fallback: number, min: number, max: number) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

// ── Vertex welding (unindexed soup -> indexed mesh respecting UV & skin boundaries) ──

function weldPrimitive(staticVertices: Float32Array<ArrayBuffer>, skinJoints: Uint16Array<ArrayBuffer>, skinWeights: Uint16Array<ArrayBuffer>, indices: Uint32Array<ArrayBuffer>, firstIndex: number, indexCount: number): SkinnedMesh {
  const vertMap = new Map<string, number>()
  const keptVerts: number[] = []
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

async function decimatePrimitive(welded: SkinnedMesh, targetTris: number, facetCreaseDeg = 0) {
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
    // Facets: the source normals are smoothed by the weld, so they must not hold the simplifier back; the
    // crease pass below rebuilds normals from the decimated planes.
    const weights = facetCreaseDeg > 0 ? [0.6, 0.6, 0, 0, 0] : [0.6, 0.6, 0.04, 0.04, 0.04]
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
  const mesh = { pos, nrm, uv, joints, weights, indices, vCount: uniqueCount }
  const out = facetCreaseDeg > 0 ? creaseNormals(mesh, facetCreaseDeg) : mesh
  const tan = await computeMikkTangents(out.pos, out.nrm, out.uv, out.indices)
  return { ...out, tan }
}

// ── Facets (#1065): hard normals at every edge sharper than the crease, smooth within a plane ──

/**
 * Rebuilds vertex normals from the triangles' own planes and splits each vertex wherever its fan crosses an edge
 * whose two faces differ by more than `creaseDeg`. Faces meeting at a shallower angle share an angle-weighted
 * normal, so a facet the decimator cut into several triangles still reads as one plane, while every facet edge
 * stays hard. UV seams and skin data are kept: a split vertex is a copy of its source vertex with a new normal.
 */
export function creaseNormals(mesh: SkinnedMesh, creaseDeg: number): SkinnedMesh {
  const { pos, uv, joints, weights, indices } = mesh
  const T = indices.length / 3
  const cosCrease = Math.cos((creaseDeg * Math.PI) / 180)
  // Weld by position only, so a UV seam does not count as a mesh border.
  const pid = new Uint32Array(mesh.vCount)
  const byPos = new Map<string, number>()
  for (let v = 0; v < mesh.vCount; v++) {
    const key = `${pos[v * 3]},${pos[v * 3 + 1]},${pos[v * 3 + 2]}`
    let id = byPos.get(key)
    if (id === undefined) { id = byPos.size; byPos.set(key, id) }
    pid[v] = id
  }
  const fn = new Float64Array(T * 3) // unit face normals
  const cornerAngle = new Float64Array(T * 3)
  for (let f = 0; f < T; f++) {
    const a = indices[f * 3], b = indices[f * 3 + 1], c = indices[f * 3 + 2]
    const P = [a, b, c].map((v) => [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]])
    const ux = P[1][0] - P[0][0], uy = P[1][1] - P[0][1], uz = P[1][2] - P[0][2]
    const vx = P[2][0] - P[0][0], vy = P[2][1] - P[0][1], vz = P[2][2] - P[0][2]
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const l = Math.hypot(nx, ny, nz)
    if (l > 0) { nx /= l; ny /= l; nz /= l }
    fn[f * 3] = nx; fn[f * 3 + 1] = ny; fn[f * 3 + 2] = nz
    for (let k = 0; k < 3; k++) {
      const p0 = P[k], p1 = P[(k + 1) % 3], p2 = P[(k + 2) % 3]
      const ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2]
      const bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2]
      const d = Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz)
      cornerAngle[f * 3 + k] = d > 0 ? Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by + az * bz) / d))) : 0
    }
  }
  // Union corners that share a position across a shallow edge.
  const parent = new Int32Array(T * 3)
  for (let i = 0; i < parent.length; i++) parent[i] = i
  const find = (i: number) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i] } return i }
  const union = (i: number, j: number) => { i = find(i); j = find(j); if (i !== j) parent[Math.max(i, j)] = Math.min(i, j) }
  const edges = new Map<number, number[]>()
  for (let f = 0; f < T; f++) {
    for (let k = 0; k < 3; k++) {
      const pa = pid[indices[f * 3 + k]], pb = pid[indices[f * 3 + (k + 1) % 3]]
      if (pa === pb) continue
      const key = pa < pb ? pa * 0x100000000 + pb : pb * 0x100000000 + pa
      let list = edges.get(key)
      if (!list) { list = []; edges.set(key, list) }
      list.push(f * 3 + k) // corner at pa; the corner at pb is f*3 + (k+1)%3
    }
  }
  for (const list of edges.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const ci = list[i], cj = list[j]
        const fi = (ci / 3) | 0, fj = (cj / 3) | 0
        const dot = fn[fi * 3] * fn[fj * 3] + fn[fi * 3 + 1] * fn[fj * 3 + 1] + fn[fi * 3 + 2] * fn[fj * 3 + 2]
        if (dot < cosCrease) continue
        const ciNext = fi * 3 + ((ci % 3) + 1) % 3
        const cjNext = fj * 3 + ((cj % 3) + 1) % 3
        // Same pid on both faces: corner ci (at pa) pairs with whichever corner of fj sits at pa.
        if (pid[indices[ci]] === pid[indices[cj]]) { union(ci, cj); union(ciNext, cjNext) } else { union(ci, cjNext); union(ciNext, cj) }
      }
    }
  }
  const sum = new Float64Array(T * 9)
  for (let c = 0; c < T * 3; c++) {
    const r = find(c), f = (c / 3) | 0, w = cornerAngle[c]
    sum[r * 3] += fn[f * 3] * w; sum[r * 3 + 1] += fn[f * 3 + 1] * w; sum[r * 3 + 2] += fn[f * 3 + 2] * w
  }
  // One output vertex per (source vertex, smoothing group).
  const outOf = new Map<number, number>()
  const src: number[] = []
  const groupOf: number[] = []
  const outIdx = new Uint32Array(indices.length)
  for (let c = 0; c < T * 3; c++) {
    const v = indices[c], r = find(c)
    const key = v * (T * 3) + r
    let o = outOf.get(key)
    if (o === undefined) { o = src.length; outOf.set(key, o); src.push(v); groupOf.push(r) }
    outIdx[c] = o
  }
  const n = src.length
  const out = {
    pos: new Float32Array(n * 3), nrm: new Float32Array(n * 3), uv: new Float32Array(n * 2),
    joints: new Uint16Array(n * 4), weights: new Uint16Array(n * 4), indices: outIdx, vCount: n,
  }
  for (let o = 0; o < n; o++) {
    const v = src[o], r = groupOf[o]
    out.pos.set(pos.subarray(v * 3, v * 3 + 3), o * 3)
    out.uv.set(uv.subarray(v * 2, v * 2 + 2), o * 2)
    out.joints.set(joints.subarray(v * 4, v * 4 + 4), o * 4)
    out.weights.set(weights.subarray(v * 4, v * 4 + 4), o * 4)
    const l = Math.hypot(sum[r * 3], sum[r * 3 + 1], sum[r * 3 + 2]) || 1
    out.nrm[o * 3] = sum[r * 3] / l; out.nrm[o * 3 + 1] = sum[r * 3 + 1] / l; out.nrm[o * 3 + 2] = sum[r * 3 + 2] / l
  }
  return out
}

async function computeMikkTangents(pos: Floats, nrm: Floats, uv: Floats, indices: Uint32Array<ArrayBuffer>) {
  try {
    // The installed package has no `isReady`: it is usable as soon as it is loaded, and waiting for nothing does no harm.
    const { isReady, generateTangents } = await import('mikktspace') as typeof import('mikktspace') & { isReady?: Promise<void> }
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

function roundFacets({ areaM2, edgeDensity, curvedShare }: FacetLook): FacetLook {
  return { areaM2: +areaM2.toFixed(3), edgeDensity: +edgeDensity.toFixed(1), curvedShare: +curvedShare.toFixed(3) }
}

/**
 * Removes the source's normal maps, which were baked against its own mesh, not the decimated one; the facet stage
 * bakes a new one. Images no material uses any more are dropped and the rest are renumbered.
 */
export function dropNormalMaps(images: readonly CharacterImage[], materials: readonly CharacterMaterial[]) {
  const used = new Set<number | undefined>()
  for (const m of materials) {
    for (const k of ['baseColorImage', 'metallicRoughnessImage', 'emissiveImage', 'occlusionImage'] as const) {
      if (Number.isInteger(m[k]) && m[k]! >= 0) used.add(m[k])
    }
  }
  const remap = new Map<number, number>()
  const kept: CharacterImage[] = []
  images.forEach((img, i) => { if (used.has(i)) { remap.set(i, kept.length); kept.push(img) } })
  const re = (i: number) => (Number.isInteger(i) && i >= 0 ? remap.get(i) ?? -1 : i)
  return {
    images: kept,
    materials: materials.map((m) => {
      const out = { ...m, normalImage: -1 }
      for (const k of ['baseColorImage', 'metallicRoughnessImage', 'emissiveImage', 'occlusionImage'] as const) if (k in m) out[k] = re(m[k]!)
      return out
    }),
  }
}

// ── Optional root-motion stripping on locomotion clips ──

function stripLocomotionRootMotion(clips: readonly CharacterClip[], aliases: Readonly<Partial<Record<CanonicalClipKey, number>>>, hipsNode: number, rawHeight: number) {
  if (hipsNode < 0) return clips
  const locoClipIndices = new Set<number>()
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

let hasMagickCache: boolean | null = null
function hasMagick() {
  if (hasMagickCache !== null) return hasMagickCache
  const r = spawnSync('magick', ['-version'], { stdio: 'ignore' })
  hasMagickCache = r.status === 0
  return hasMagickCache
}

function optimizeImages(images: CharacterImage[], materials: readonly CharacterMaterial[], maxTexSize: number, baseTexSize: number, warnings: string[]) {
  if (!maxTexSize || maxTexSize <= 0 || !images.length) return images
  if (!hasMagick()) {
    const msg = `ImageMagick ("magick") not found — skipped downscaling ${images.length} texture(s) to ${maxTexSize}px; packed textures may be oversized`
    console.warn(`[character-pack] WARNING: ${msg}`)
    warnings.push(msg)
    return images
  }
  const baseImageIndices = new Set(materials.map((m) => m.baseColorImage))
  const normalImageIndices = new Set(materials.map((m) => m.normalImage).filter((i) => i >= 0))
  const scratch = mkdtempSync(join(tmpdir(), 'vw-chr-tex-'))
  try {
    return images.map((img, i) => {
      if (!img.bytes.byteLength) return img
      const isNormal = normalImageIndices.has(i)
      const side = baseImageIndices.has(i) && !isNormal ? baseTexSize : maxTexSize
      const inExt = img.mimeType === 'image/jpeg' ? '.jpg' : img.mimeType === 'image/webp' ? '.webp' : '.png'
      const outExt = isNormal ? '.png' : '.webp'
      const outMime = isNormal ? 'image/png' : 'image/webp'
      const inPath = join(scratch, `in_${i}${inExt}`)
      const outPath = join(scratch, `out_${i}${outExt}`)
      writeFileSync(inPath, img.bytes)
      const args = [
        inPath,
        '-resize', `${side}x${side}>`,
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
  baseTexSize,
  faceOffsetDeg = 0,
  keepRootMotion = false,
  facetCreaseDeg = DEFAULT_FACET_CREASE_DEG,
  keepNormalMaps,
}: CharacterImportOptions) {
  const t0 = performance.now()
  const warnings: string[] = []
  targetTris = Math.round(finiteNum(targetTris, 16000, 0, 500000))
  heightM = finiteNum(heightM, DEFAULT_CHARACTER_HEIGHT_CELLS / 10, 0.2, 20)
  maxTexSize = Math.round(finiteNum(maxTexSize, 1024, 0, 4096))
  baseTexSize = Math.round(finiteNum(baseTexSize, maxTexSize, 1, 4096))
  faceOffsetDeg = finiteNum(faceOffsetDeg, 0, -360, 360)
  facetCreaseDeg = finiteNum(facetCreaseDeg, DEFAULT_FACET_CREASE_DEG, 0, 180)
  keepNormalMaps ??= facetCreaseDeg <= 0
  const rawBuf = glbBytes ? Buffer.from(glbBytes) : readFileSync(glbPath!)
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
  const optimizedParts: PackedPart[] = []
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
    const opt = await decimatePrimitive(welded, primBudget, facetCreaseDeg)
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
  const dropped = keepNormalMaps ? parsed : dropNormalMaps(parsed.images, parsed.materials)
  let { materials } = dropped
  const keptImages = [...dropped.images]
  // Loaded only for the opt-in facet stage, so serving or importing a smooth pack needs none of its modules.
  const facets = facetCreaseDeg > 0 ? await import('./character-facets.ts') : null
  if (facets) {
    const { writePng } = await import('./detail.ts')
    // The source's facets, which the decimation cannot keep, go into a normal map for each textured material.
    const size = maxTexSize > 0 ? maxTexSize : 1024
    const sources = facets.sourceMeshes(parsed)
    materials = materials.map((m, mi) => {
      const parts = optimizedParts.filter((p) => p.materialIndex === mi)
      if (!parts.length || m.baseColorImage < 0) return m
      const bake = facets.bakeFacetNormalMap({ source: sources.filter((p) => p.materialIndex === mi), low: parts, size })
      const overlap = bake.stats.sourceOverlap / Math.max(1, bake.stats.texels)
      if (overlap > 0.001) {
        const msg = `material ${mi}: ${(100 * overlap).toFixed(2)}% of the normal map sits where source UV islands overlap; the facet transfer there is ambiguous`
        console.warn(`[character-pack] WARNING: ${msg}`)
        warnings.push(msg)
      }
      keptImages.push({ mimeType: 'image/png', bytes: new Uint8Array(writePng(size, size, bake.rgba)) })
      return { ...m, normalImage: keptImages.length - 1 }
    })
  }
  const images = optimizeImages(keptImages, materials, maxTexSize, baseTexSize, warnings)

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
    materials,
    rootNorm,
    bounds,
    clips,
    clipAliases: resolveClipAliases(clips),
  }

  // Ambient occlusion in the bind pose, the same stage for every character (character-ao.ts, #1066).
  const packed = writeCharacterPack({ ...asset, ao: bakeCharacterAo(asset) })
  // The facet check's reference (#1065): how faceted the source's authored shading is (its own corner normals, no
  // map). The check measures the pack itself against this.
  const sourceFacets = facets ? roundFacets(facets.facetMetrics({ ...parsed, rootNorm }, null)) : null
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
    ...(sourceFacets ? { sourceFacets } : {}),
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
  const has = (flag: string) => argv.includes(flag)
  const opt = <T extends string | undefined>(flag: string, fallback: T) => {
    const i = argv.indexOf(flag)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
  }

  if (has('--help') || has('-h')) {
    console.log([
      'Usage:',
      '  npm --prefix engine run character -- <model.glb> [--name slug] [--tris 16000] [--height 1.76] [--tex 1024] [--base-tex 2048] [--face 0] [--crease 0] [--ship]',
      '    --base-tex  separate colour texture cap, e.g. 2048 for the player (defaults to --tex)',
      '    --crease  facet crease in degrees, e.g. 20: hard normals at sharper edges and the source\'s shading baked into a normal map (default 0: smooth, keeps the source\'s normal maps)',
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

  const arg = <T extends number | undefined>(flag: string, fallback: T) => {
    const raw = opt(flag, undefined)
    if (raw === undefined) return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`invalid numeric value for ${flag}: "${raw}"`)
    return n
  }
  const res = await importCharacterGlb({
    glbPath: resolved,
    name: opt('--name', undefined),
    outDir: has('--ship') ? SHIPPED_CHARACTERS_DIR : resolve(opt('--out-dir', LOCAL_CHARACTERS_DIR)),
    targetTris: arg('--tris', 16000),
    heightM: arg('--height', 1.76),
    maxTexSize: arg('--tex', 1024),
    baseTexSize: arg('--base-tex', undefined),
    faceOffsetDeg: arg('--face', 0),
    keepRootMotion: has('--keep-root-motion'),
    facetCreaseDeg: arg('--crease', DEFAULT_FACET_CREASE_DEG),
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
