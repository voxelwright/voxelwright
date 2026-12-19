// Reusable bespoke wheel pack builder & inspector (`WHL1`, #1094).
//
// Builds validated 3-LOD indexed `WHL1` wheel packs from:
//   - Any 3D rim/wheel GLB (`packWheelFromGlb`), normalized to unit wheel coordinates and simplified via meshoptimizer
//     into 3 LODs (L0 full detail, L1 mid <30% tris, L2 far <=120 tris) with outward CCW winding (`cullMode: 'back'`).
//   - A standalone single-view wheel crop PNG (`packWheelFromCrop`, tyre >= 175 px across, #2097), built by the
//     assembler's `wheel_build.py --crop` in its Python venv. Wheels off 2x2 studio sheets still go through `--ref-views`.
//   - Validates `<id>.bin` wheel packs (`inspectWheelPackFile`) for `sf/build.mjs`, Car Factory, and CI gates,
//     enforcing strictly in-game wheel IDs (zero real-world brand names).
//
// Usage:
//   node engine/sf/wheel-pack.mjs inspect <wheel.bin>
//   node engine/sf/wheel-pack.mjs --crop <wheel.png> <out.bin> --id <wheel_id>
//   node engine/sf/wheel-pack.mjs from-glb <rim.glb> <out.bin> --id <wheel_id> [--rim-share 0.68] [--tread rib|block|slick]

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertValidWheelId, decodeWheelPack, encodeWheelPack, isValidWheelId,
  WHEEL_LOD_COUNT, WHEEL_PACK_MAGIC, WHEEL_VERT_FLOATS,
} from '../page/wheel-pack.ts'
import { buildWheelMeshIndexed, decodeRimMesh } from '../page/wheels.ts'
import { bakeHeroRimCenter } from './wheel-rim.mjs'

/** Hard disk ceiling for one reusable wheel pack (2 MiB uncompressed; typical pack is ~100–250 KiB). */
export const WHEEL_PACK_MAX_BYTES = 2 * 1024 * 1024
const WHEEL_FILE_RE = /^([a-z0-9][a-z0-9_-]{0,63})\.bin$/

/** Verifies outward CCW winding, zero degenerate triangles, and LOD reduction budgets on a decoded WHL1 pack. */
export function auditWheelPack(pack) {
  const { header, lods } = pack
  assertValidWheelId(header.id)
  if (lods.length !== WHEEL_LOD_COUNT) throw new Error(`${header.id}: expected ${WHEEL_LOD_COUNT} LODs`)
  const stats = []
  for (const lod of lods) {
    const v = lod.vertices
    const idx = lod.indices
    let inward = 0
    let degenerate = 0
    let mixedKind = 0
    for (let i = 0; i < lod.indexCount; i += 3) {
      const a = idx[i] * WHEEL_VERT_FLOATS
      const b = idx[i + 1] * WHEEL_VERT_FLOATS
      const c = idx[i + 2] * WHEEL_VERT_FLOATS
      const ka = Math.round(v[a + 13]), kb = Math.round(v[b + 13]), kc = Math.round(v[c + 13])
      if (ka !== kb || kb !== kc) mixedKind++
      const ex = v[b] - v[a], ey = v[b + 1] - v[a + 1], ez = v[b + 2] - v[a + 2]
      const fx = v[c] - v[a], fy = v[c + 1] - v[a + 1], fz = v[c + 2] - v[a + 2]
      const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx
      const area2 = Math.hypot(nx, ny, nz)
      if (area2 < 1e-10) { degenerate++; continue }
      const vnx = v[a + 3] + v[b + 3] + v[c + 3]
      const vny = v[a + 4] + v[b + 4] + v[c + 4]
      const vnz = v[a + 5] + v[b + 5] + v[c + 5]
      if (nx * vnx + ny * vny + nz * vnz < 0) inward++
    }
    stats.push({
      lod: lod.lod,
      vertices: lod.vertexCount,
      triangles: lod.indexCount / 3,
      inward,
      degenerate,
      mixedKind,
    })
    if (inward > 0) throw new Error(`${header.id} L${lod.lod}: ${inward} inward-wound triangles`)
    if (degenerate > 0) throw new Error(`${header.id} L${lod.lod}: ${degenerate} degenerate triangles`)
    if (mixedKind > 0) throw new Error(`${header.id} L${lod.lod}: ${mixedKind} triangles mix finish kinds across vertices`)
  }
  const t0 = stats[0].triangles
  const t1 = stats[1].triangles
  const t2 = stats[2].triangles
  // The builder's own budget (assemble/wheel_build.py `gate`). A light wheel may spend up to 1,400 triangles here.
  const most = Math.max(1400, Math.floor(t0 * 0.45))
  if (t1 > most) throw new Error(`${header.id}: L1 has ${t1} triangles, over its budget of ${most} (L0 has ${t0})`)
  if (t2 > 120 || stats[2].vertices > 80) {
    throw new Error(`${header.id}: L2 exceeds far budget (${t2} tris / ${stats[2].vertices} verts; max 120 / 80)`)
  }
  return { id: header.id, source: header.source, rimShare: header.rimShare, style: header.style, lods: stats }
}

/** Validates a `<wheelId>.bin` file on disk or in memory for build/shipping gates. */
export function inspectWheelPackFile(fileName, rawBytes) {
  const m = WHEEL_FILE_RE.exec(fileName)
  if (!m) throw new Error(`${fileName} is not named <wheel_id>.bin`)
  const id = m[1]
  if (!isValidWheelId(id)) throw new Error(`${fileName}: invalid or brand-tainted wheel id "${id}"`)
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes)
  if (bytes.byteLength < 12 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== WHEEL_PACK_MAGIC) {
    throw new Error(`${fileName} is not a ${WHEEL_PACK_MAGIC} pack`)
  }
  if (bytes.byteLength > WHEEL_PACK_MAX_BYTES) {
    throw new Error(`${fileName}: ${(bytes.byteLength / 1024).toFixed(0)} KiB exceeds ${(WHEEL_PACK_MAX_BYTES / 1024).toFixed(0)} KiB limit`)
  }
  const pack = decodeWheelPack(bytes)
  if (pack.header.id !== id) throw new Error(`${fileName}: header id "${pack.header.id}" does not match filename "${id}"`)
  const audit = auditWheelPack(pack)
  return { id, fileName: m[0], bytes: bytes.byteLength, header: pack.header, audit }
}

/** Ensures every triangle in an indexed mesh has outward CCW winding agreeing with its vertex normals, dropping degenerates. */
function enforceOutwardWinding(mesh) {
  const v = mesh.vertices
  const srcIdx = mesh.indices
  const kept = []
  for (let i = 0; i < mesh.indexCount; i += 3) {
    const i0 = srcIdx[i], i1 = srcIdx[i + 1], i2 = srcIdx[i + 2]
    if (i0 === i1 || i1 === i2 || i0 === i2) continue
    const a = i0 * WHEEL_VERT_FLOATS, b = i1 * WHEEL_VERT_FLOATS, c = i2 * WHEEL_VERT_FLOATS
    const ex = v[b] - v[a], ey = v[b + 1] - v[a + 1], ez = v[b + 2] - v[a + 2]
    const fx = v[c] - v[a], fy = v[c + 1] - v[a + 1], fz = v[c + 2] - v[a + 2]
    const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx
    if (Math.hypot(nx, ny, nz) < 1e-10) continue
    const vnx = v[a + 3] + v[b + 3] + v[c + 3]
    const vny = v[a + 4] + v[b + 4] + v[c + 4]
    const vnz = v[a + 5] + v[b + 5] + v[c + 5]
    if (nx * vnx + ny * vny + nz * vnz < 0) kept.push(i0, i2, i1)
    else kept.push(i0, i1, i2)
  }
  const use32 = mesh.vertexCount > 65535
  const indices = use32 ? new Uint32Array(new ArrayBuffer(kept.length * 4)) : new Uint16Array(new ArrayBuffer(kept.length * 2))
  indices.set(kept)
  return { ...mesh, indices, indexFormat: use32 ? 'uint32' : 'uint16', indexCount: kept.length }
}

/**
 * Packs a 3D rim GLB into a full 3-LOD reusable `WHL1` wheel pack (integrating the sculpted 3D rim centre into the
 * calibrated 3-LOD tyre, rim lip/barrel, ventilated brake rotor, and fixed multi-piston caliper).
 */
export function packWheelFromGlb(glbPath, {
  id,
  rimShare = 0.68,
  tread = 'rib',
  shoulder = 0.35,
  lettering = true,
  rim = [0.60, 0.62, 0.66],
  caliper = [0.55, 0.08, 0.06],
  cap = [0.08, 0.09, 0.11],
  targetTris = 1600,
  cacheDir = null,
} = {}) {
  assertValidWheelId(id)
  const bakedRim = bakeHeroRimCenter(glbPath, {
    targetTris,
    rimRadius: rimShare,
    faceZ0: -0.18,
    faceZ1: 0.44,
    cacheDir,
  })
  // Validate decoded soup finiteness
  decodeRimMesh({ count: bakedRim.count, dataB64: bakedRim.dataB64 })
  const look = {
    size: rimShare,
    tread,
    shoulder,
    lettering,
    rim,
    caliper,
    cap,
    rimMesh: { count: bakedRim.count, dataB64: bakedRim.dataB64 },
  }
  const l0 = enforceOutwardWinding(buildWheelMeshIndexed(look, 0))
  const l1 = enforceOutwardWinding(buildWheelMeshIndexed(look, 1))
  const l2 = enforceOutwardWinding(buildWheelMeshIndexed(look, 2))
  const bytes = encodeWheelPack({
    id,
    source: 'glb',
    rimShare,
    style: 'glb-rim',
    tread,
    shoulder,
    lettering,
    caliper,
    cap,
    finish: { color: rim, metallic: 0.82, roughness: 0.28, clearcoat: 0.72 },
  }, [l0, l1, l2])
  const audit = auditWheelPack(decodeWheelPack(bytes))
  return { bytes, audit, rimStats: bakedRim.stats }
}

/** The smallest side of a standalone wheel crop, matching `wheel_build.py`'s `CROP_MIN_DIAMETER_PX`. */
export const WHEEL_CROP_MIN_PX = 175

/** The assembler's Python, found as `assemble/run.mjs` finds it. */
export function assemblerPython() {
  return process.env.VW_ASSEMBLE_PYTHON ?? join(homedir(), '.village/engine/assemble/venv/bin/python')
}

/** Packs a standalone single-view wheel crop PNG into a `WHL1` wheel pack. */
export function packWheelFromCrop(cropPath, { id, python = assemblerPython() } = {}) {
  assertValidWheelId(id)
  const png = readFileSync(cropPath)
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error(`${cropPath} is not a PNG`)
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  if (Math.min(width, height) < WHEEL_CROP_MIN_PX || Math.max(width, height) > 1.15 * Math.min(width, height)) {
    throw new Error(`${cropPath} is ${width}x${height}: a wheel crop is square and at least ${WHEEL_CROP_MIN_PX} px`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'vw-wheel-crop-'))
  try {
    const builder = fileURLToPath(new URL('./assemble/wheel_build.py', import.meta.url))
    const out = join(dir, 'wheel.bin'), meta = join(dir, 'wheel.json')
    const run = spawnSync(python, ['-I', '-B', builder, '--id', id, '--out', out, '--meta', meta, '--crop', cropPath], { encoding: 'utf8' })
    if (run.error) throw new Error(`wheel ${id}: cannot run ${python}: ${run.error.message}`)
    if (run.status !== 0) throw new Error(`wheel ${id}: ${run.stderr.trim().split('\n').at(-1)}`)
    const bytes = readFileSync(out)
    return { bytes, audit: auditWheelPack(decodeWheelPack(bytes)), meta: JSON.parse(readFileSync(meta, 'utf8')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function writeWheelPackAtomic(outPath, bytes) {
  mkdirSync(dirname(outPath), { recursive: true })
  const tmp = `${outPath}.${process.pid}.part`
  writeFileSync(tmp, bytes)
  renameSync(tmp, outPath)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'inspect' && rest[0]) {
    const info = inspectWheelPackFile(basename(rest[0]), readFileSync(rest[0]))
    console.log(JSON.stringify(info, null, 2))
  } else if (cmd === '--crop' && rest[0] && rest[1]) {
    const i = rest.indexOf('--id')
    const id = i >= 0 ? rest[i + 1] : basename(rest[1], '.bin')
    const res = packWheelFromCrop(rest[0], { id })
    writeWheelPackAtomic(rest[1], res.bytes)
    console.log(`wheel ${id}: ${res.bytes.byteLength} B  L0=${res.audit.lods[0].triangles}t L1=${res.audit.lods[1].triangles}t L2=${res.audit.lods[2].triangles}t`)
  } else if (cmd === 'from-glb' && rest[0] && rest[1]) {
    const glbPath = rest[0], outPath = rest[1]
    const flag = (k, def) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : def }
    const id = flag('id', basename(outPath, '.bin'))
    const rimShare = Number(flag('rim-share', '0.68'))
    const tread = flag('tread', 'rib')
    const res = packWheelFromGlb(glbPath, { id, rimShare, tread })
    writeWheelPackAtomic(outPath, res.bytes)
    console.log(`wheel ${id}: ${res.bytes.byteLength} B  L0=${res.audit.lods[0].triangles}t L1=${res.audit.lods[1].triangles}t L2=${res.audit.lods[2].triangles}t`)
  } else {
    console.error('Usage:\n  node engine/sf/wheel-pack.mjs inspect <wheel.bin>\n  node engine/sf/wheel-pack.mjs --crop <wheel.png> <out.bin> --id <wheel_id>\n  node engine/sf/wheel-pack.mjs from-glb <rim.glb> <out.bin> --id <wheel_id> [--rim-share 0.68]')
    process.exit(2)
  }
}
