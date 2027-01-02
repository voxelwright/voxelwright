// Regression check (#3223): rear lamp assemblies physically embedded in an articulated
// `PANEL_REAR_BUMPER` (bone 21) or `PANEL_TAILGATE` (bone 23) must bind to their owning
// panel bone across both GLB (L0) and VLOD1 (L1..L4) decoders so lamps follow drooping
// bumpers and lifted decklids without floating, slicing, or tearing triangles, while
// genuinely body-mounted rear lamps stay on `BODY` (bone 0).
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  decodeSculptedGlb,
  decodeSculptedVlod,
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  SCULPTED_MATERIAL_FLOATS,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
} from '../page/sculpted-car-decode.ts'
import {
  CALIBER_HAWK_PATROL_MANIFEST,
  getSculptedCarManifest,
} from '../page/sculpted-car-manifest.ts'
import { fillSculptedRig, SCULPTED_POSE_WORDS } from '../page/sculpted-car-rig.ts'
import type { HuskCarPose } from '../page/husk-car.ts'

const ok = (msg: string) => console.log(`  ok   ${msg}`)

function packGlb(doc: Record<string, unknown>, bin: Uint8Array): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(doc))
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4
  const binPad = (4 - (bin.byteLength % 4)) % 4
  const jsonLen = jsonBytes.length + jsonPad
  const binLen = bin.byteLength + binPad
  const total = 12 + 8 + jsonLen + 8 + binLen
  const out = new ArrayBuffer(total)
  const dv = new DataView(out)
  const u8 = new Uint8Array(out)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, total, true)
  let off = 12
  dv.setUint32(off, jsonLen, true); off += 4
  dv.setUint32(off, 0x4e4f534a, true); off += 4
  u8.set(jsonBytes, off); off += jsonBytes.length
  for (let i = 0; i < jsonPad; i++) u8[off++] = 0x20
  dv.setUint32(off, binLen, true); off += 4
  dv.setUint32(off, 0x004e4942, true); off += 4
  u8.set(bin, off)
  return out
}

interface QuadDef {
  readonly x: number
  readonly y0: number
  readonly y1: number
  readonly z0: number
  readonly z1: number
  readonly normal?: readonly [number, number, number]
}

function makeGridQuad(
  quads: readonly QuadDef[],
  subdivY = 4,
  subdivZ = 4,
): { pos: Float32Array; nrm: Float32Array; idx: Uint16Array } {
  const posList: number[] = []
  const nrmList: number[] = []
  const idxList: number[] = []
  for (const q of quads) {
    const base = posList.length / 3
    const n = q.normal ?? [-1, 0, 0]
    for (let iy = 0; iy <= subdivY; iy++) {
      const y = q.y0 + (q.y1 - q.y0) * (iy / subdivY)
      for (let iz = 0; iz <= subdivZ; iz++) {
        const z = q.z0 + (q.z1 - q.z0) * (iz / subdivZ)
        posList.push(q.x, y, z)
        nrmList.push(n[0], n[1], n[2])
      }
    }
    const stride = subdivZ + 1
    for (let iy = 0; iy < subdivY; iy++) {
      for (let iz = 0; iz < subdivZ; iz++) {
        const a = base + iy * stride + iz
        const b = a + 1
        const c = a + stride
        const d = c + 1
        idxList.push(a, b, d, a, d, c)
      }
    }
  }
  return {
    pos: Float32Array.from(posList),
    nrm: Float32Array.from(nrmList),
    idx: Uint16Array.from(idxList),
  }
}

function buildSyntheticRearCarGlb(coincideAll = false): ArrayBuffer {
  const chunks: Uint8Array[] = []
  let byteOffset = 0
  const bufferViews: Record<string, unknown>[] = []
  const accessors: Record<string, unknown>[] = []
  const pushBuf = (
    typed: Float32Array | Uint16Array,
    componentType: number,
    type: string,
    count: number,
  ): number => {
    const pad = (4 - (byteOffset % 4)) % 4
    if (pad) {
      chunks.push(new Uint8Array(pad))
      byteOffset += pad
    }
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    chunks.push(bytes)
    const bv = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength })
    byteOffset += bytes.byteLength
    const acc = accessors.length
    accessors.push({ bufferView: bv, componentType, count, type })
    return acc
  }

  const meshes: Record<string, unknown>[] = []
  const addMesh = (quads: readonly QuadDef[], matIdx: number, subdiv = 4): number => {
    const g = makeGridQuad(quads, subdiv, subdiv)
    const id = meshes.length
    meshes.push({
      primitives: [{
        attributes: {
          POSITION: pushBuf(g.pos, 5126, 'VEC3', g.pos.length / 3),
          NORMAL: pushBuf(g.nrm, 5126, 'VEC3', g.nrm.length / 3),
        },
        indices: pushBuf(g.idx, 5123, 'SCALAR', g.idx.length),
        material: matIdx,
      }],
    })
    return id
  }

  const nodes: Record<string, unknown>[] = []
  const addNode = (n: Record<string, unknown>): number => {
    const id = nodes.length
    nodes.push(n)
    return id
  }

  if (coincideAll) {
    const shared = addMesh([{ x: -2.0, y0: 0.4, y1: 0.6, z0: -0.2, z1: 0.2 }], 0, 2)
    const ext = addNode({
      name: 'Exterior',
      children: [
        addNode({ name: 'BODY', mesh: shared, extras: { partId: SCULPTED_PART_ID.BODY } }),
        addNode({ name: 'REAR_BUMPER', mesh: shared, extras: { partId: SCULPTED_PART_ID.REAR_BUMPER, pivot: [-2.12, 0.50, 0] } }),
        addNode({ name: 'TAILGATE', mesh: shared, extras: { partId: SCULPTED_PART_ID.TAILGATE, pivot: [-1.82, 1.05, 0] } }),
        addNode({ name: 'Light_tail_Coincide', mesh: shared, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
      ],
    })
    const bin = new Uint8Array(byteOffset)
    let p = 0
    for (const c of chunks) { bin.set(c, p); p += c.byteLength }
    return packGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [ext] }],
      buffers: [{ byteLength: byteOffset }],
      bufferViews,
      accessors,
      materials: [{ name: 'Paint', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.1, 0.1, 1] } }],
      meshes,
      nodes,
    }, bin)
  }

  // Realistic rear layout: BODY quarter panel on outer flanks (X=-1.80, |Z|=0.88..0.96),
  // REAR_BUMPER across lower rear (X=-2.40, Y=0.15..0.64), TAILGATE across upper rear fascia (X=-2.40, Y=0.68..1.05).
  const bodyMesh = addMesh([
    { x: -1.80, y0: 0.72, y1: 1.04, z0: 0.86, z1: 0.96 },
    { x: -1.80, y0: 0.72, y1: 1.04, z0: -0.96, z1: -0.86 },
  ], 0, 5)
  const bumperMesh = addMesh([
    { x: -2.40, y0: 0.15, y1: 0.64, z0: -0.92, z1: 0.92 },
  ], 0, 12)
  const tailgateMesh = addMesh([
    { x: -2.40, y0: 0.68, y1: 1.05, z0: -0.82, z1: 0.82 },
  ], 0, 10)
  // Four distinct rear lamp assemblies, all authored with partId=LAMPS_REAR and no panelBone extra:
  const bumperReflectorMesh = addMesh([
    { x: -2.41, y0: 0.29, y1: 0.34, z0: 0.48, z1: 0.68 },
  ], 1, 2)
  const tailgateTailMesh = addMesh([
    { x: -2.41, y0: 0.78, y1: 0.88, z0: 0.36, z1: 0.76 },
  ], 1, 3)
  const tailgateChmslMesh = addMesh([
    { x: -2.41, y0: 0.93, y1: 0.96, z0: -0.16, z1: 0.16 },
  ], 1, 2)
  const bodyQuarterLampMesh = addMesh([
    { x: -1.81, y0: 0.82, y1: 0.92, z0: 0.89, z1: 0.95 },
  ], 1, 2)
  // Mixed single glTF node containing BOTH a left bumper reflector AND a left tailgate lamp:
  const mixedRearLampMesh = addMesh([
    { x: -2.41, y0: 0.29, y1: 0.34, z0: -0.68, z1: -0.48 },
    { x: -2.41, y0: 0.78, y1: 0.88, z0: -0.76, z1: -0.36 },
  ], 1, 2)

  const ext = addNode({
    name: 'Exterior',
    children: [
      addNode({ name: 'BODY.0', mesh: bodyMesh, extras: { partId: SCULPTED_PART_ID.BODY } }),
      addNode({ name: 'REAR_BUMPER.1', mesh: bumperMesh, extras: { partId: SCULPTED_PART_ID.REAR_BUMPER, pivot: [-2.125, 0.518, 0] } }),
      addNode({ name: 'TAILGATE.2', mesh: tailgateMesh, extras: { partId: SCULPTED_PART_ID.TAILGATE, pivot: [-1.819, 1.058, 0] } }),
      addNode({ name: 'Light_tail_BumperReflector', mesh: bumperReflectorMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
      addNode({ name: 'Light_tail_Main_R', mesh: tailgateTailMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
      addNode({ name: 'Light_tail_CHMSL', mesh: tailgateChmslMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
      addNode({ name: 'Light_tail_BodyQuarter', mesh: bodyQuarterLampMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
      addNode({ name: 'LAMPS_REAR_Mixed_L', mesh: mixedRearLampMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
    ],
  })

  const bin = new Uint8Array(byteOffset)
  let p = 0
  for (const c of chunks) { bin.set(c, p); p += c.byteLength }
  return packGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [ext] }],
    buffers: [{ byteLength: byteOffset }],
    bufferViews,
    accessors,
    materials: [
      { name: 'BodyPaint', pbrMetallicRoughness: { baseColorFactor: [0.05, 0.05, 0.06, 1] } },
      { name: 'RubyLamp', emissiveFactor: [1, 0.02, 0.01], pbrMetallicRoughness: { baseColorFactor: [0.5, 0.02, 0.02, 1] } },
    ],
    meshes,
    nodes,
  }, bin)
}

function assertNoSplitTriangles(geo: ArrayBuffer, indices: Uint32Array, label: string): void {
  const u8 = new Uint8Array(geo)
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const b0 = u8[indices[i] * SCULPTED_VERTEX_STRIDE + 40]
    const b1 = u8[indices[i + 1] * SCULPTED_VERTEX_STRIDE + 40]
    const b2 = u8[indices[i + 2] * SCULPTED_VERTEX_STRIDE + 40]
    assert.ok(b0 === b1 && b1 === b2, `${label}: triangle ${i / 3} split across bones [${b0}, ${b1}, ${b2}]`)
  }
}

function bonesInYRange(geo: ArrayBuffer, minY: number, maxY: number, zMin = -2, zMax = 2): Set<number> {
  const f32 = new Float32Array(geo)
  const u8 = new Uint8Array(geo)
  const nv = geo.byteLength / SCULPTED_VERTEX_STRIDE
  const bones = new Set<number>()
  for (let i = 0; i < nv; i++) {
    const bo = i * SCULPTED_VERTEX_STRIDE
    if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR) continue
    const y = f32[(bo >> 2) + 1]
    const z = f32[(bo >> 2) + 2]
    if (y >= minY && y <= maxY && z >= zMin && z <= zMax) bones.add(u8[bo + 40])
  }
  return bones
}

function bonesInAbsZRange(geo: ArrayBuffer, minAbsZ: number, maxAbsZ: number, minY = -2, maxY = 4): Set<number> {
  const f32 = new Float32Array(geo)
  const u8 = new Uint8Array(geo)
  const nv = geo.byteLength / SCULPTED_VERTEX_STRIDE
  const bones = new Set<number>()
  for (let i = 0; i < nv; i++) {
    const bo = i * SCULPTED_VERTEX_STRIDE
    if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR) continue
    const y = f32[(bo >> 2) + 1]
    const az = Math.abs(f32[(bo >> 2) + 2])
    if (y >= minY && y <= maxY && az >= minAbsZ && az <= maxAbsZ) bones.add(u8[bo + 40])
  }
  return bones
}

function buildSyntheticSplitLiftgateGlb(): ArrayBuffer {
  const chunks: Uint8Array[] = []
  let byteOffset = 0
  const bufferViews: Record<string, unknown>[] = []
  const accessors: Record<string, unknown>[] = []
  const pushBuf = (
    typed: Float32Array | Uint16Array,
    componentType: number,
    type: string,
    count: number,
  ): number => {
    const pad = (4 - (byteOffset % 4)) % 4
    if (pad) {
      chunks.push(new Uint8Array(pad))
      byteOffset += pad
    }
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    chunks.push(bytes)
    const bv = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength })
    byteOffset += bytes.byteLength
    const acc = accessors.length
    accessors.push({ bufferView: bv, componentType, count, type })
    return acc
  }
  const meshes: Record<string, unknown>[] = []
  const addMesh = (quads: readonly QuadDef[], matIdx: number, subdiv = 4): number => {
    const g = makeGridQuad(quads, subdiv, subdiv)
    const id = meshes.length
    meshes.push({
      primitives: [{
        attributes: {
          POSITION: pushBuf(g.pos, 5126, 'VEC3', g.pos.length / 3),
          NORMAL: pushBuf(g.nrm, 5126, 'VEC3', g.nrm.length / 3),
        },
        indices: pushBuf(g.idx, 5123, 'SCALAR', g.idx.length),
        material: matIdx,
      }],
    })
    return id
  }
  const nodes: Record<string, unknown>[] = []
  const addNode = (n: Record<string, unknown>): number => {
    const id = nodes.length
    nodes.push(n)
    return id
  }

  // Quarter-panel BODY flanks outboard of |z| = 0.635 m (left and right):
  const bodyMesh = addMesh([
    { x: -2.32, y0: 0.90, y1: 1.18, z0: 0.635, z1: 0.90 },
    { x: -2.32, y0: 0.90, y1: 1.18, z0: -0.90, z1: -0.635 },
  ], 0, 6)
  // Narrow primary TAILGATE sheet metal spanning |z| <= 0.63 m:
  const tailgateMesh = addMesh([
    { x: -2.34, y0: 0.68, y1: 1.24, z0: -0.63, z1: 0.63 },
  ], 0, 10)
  // Stray tiny gasket strip tagged TAILGATE wrapping outboard of the liftgate seam (< 2% of liftgate area):
  const strayGasketMesh = addMesh([
    { x: -2.33, y0: 0.93, y1: 0.94, z0: 0.64, z1: 0.84 },
    { x: -2.33, y0: 0.93, y1: 0.94, z0: -0.84, z1: -0.64 },
  ], 0, 2)
  // Split rear taillights with a crisp 4 mm liftgate seam at |z| = 0.629..0.633:
  const innerLampMesh = addMesh([
    { x: -2.35, y0: 0.94, y1: 1.10, z0: 0.36, z1: 0.628 },
    { x: -2.35, y0: 0.94, y1: 1.10, z0: -0.628, z1: -0.36 },
  ], 1, 4)
  const outerLampMesh = addMesh([
    { x: -2.33, y0: 0.94, y1: 1.12, z0: 0.634, z1: 0.85 },
    { x: -2.33, y0: 0.94, y1: 1.12, z0: -0.85, z1: -0.634 },
  ], 1, 4)

  const ext = addNode({
    name: 'Exterior',
    children: [
      addNode({ name: 'BODY.0', mesh: bodyMesh, extras: { partId: SCULPTED_PART_ID.BODY } }),
      addNode({ name: 'Liftgate.Skin', mesh: tailgateMesh, extras: { partId: SCULPTED_PART_ID.TAILGATE, pivot: [-1.86, 1.56, 0] } }),
      addNode({ name: 'TailLamp.Gasket.Stray', mesh: strayGasketMesh, extras: { partId: SCULPTED_PART_ID.TAILGATE, pivot: [-1.86, 1.56, 0] } }),
      addNode({ name: 'TailLamp.Inner', mesh: innerLampMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
      addNode({ name: 'TailLamp.Outer', mesh: outerLampMesh, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR, lightRole: 'tail' } }),
    ],
  })

  const bin = new Uint8Array(byteOffset)
  let p = 0
  for (const c of chunks) { bin.set(c, p); p += c.byteLength }
  return packGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [ext] }],
    buffers: [{ byteLength: byteOffset }],
    bufferViews,
    accessors,
    materials: [
      { name: 'BodyPaint', pbrMetallicRoughness: { baseColorFactor: [0.42, 0.44, 0.48, 1] } },
      { name: 'RubyLamp', emissiveFactor: [1, 0.02, 0.01], pbrMetallicRoughness: { baseColorFactor: [0.5, 0.02, 0.02, 1] } },
    ],
    meshes,
    nodes,
  }, bin)
}

function packSyntheticVlod(baseTier: { geo: ArrayBuffer; indices: Uint32Array }, rig: readonly {
  index: number
  name: string
  pivot: readonly [number, number, number]
  axis: readonly [number, number, number]
  openRadians: number
  present: boolean
}[]): ArrayBuffer {
  // Build L1 with full geometry (with all LAMPS_REAR reset to bone=0 to simulate legacy baked VLOD),
  // and L2..L4 with progressively sparser triangles (L4 keeps just 1 triangle per lamp!).
  const resetGeo = baseTier.geo.slice(0)
  const resetU8 = new Uint8Array(resetGeo)
  const nv = resetGeo.byteLength / SCULPTED_VERTEX_STRIDE
  for (let i = 0; i < nv; i++) {
    const bo = i * SCULPTED_VERTEX_STRIDE
    if (resetU8[bo + 43] === SCULPTED_PART_ID.LAMPS_REAR) resetU8[bo + 40] = SCULPTED_BONE.BODY
  }

  // Coarse L4 tier: 1 body triangle + 1 bumper reflector tri + 1 tailgate lamp tri (all bone=0 on lamps).
  const coarseVerts = 9
  const coarseGeo = new ArrayBuffer(coarseVerts * SCULPTED_VERTEX_STRIDE)
  const cf32 = new Float32Array(coarseGeo)
  const cu8 = new Uint8Array(coarseGeo)
  const writeVert = (vi: number, x: number, y: number, z: number, bone: number, partId: number, role: number) => {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    const fo = bo >> 2
    cf32[fo] = x; cf32[fo + 1] = y; cf32[fo + 2] = z
    cu8[bo + 40] = bone
    cu8[bo + 41] = 0
    cu8[bo + 42] = role
    cu8[bo + 43] = partId
  }
  // Body tri far away
  writeVert(0, -1.80, 0.85, 0.90, SCULPTED_BONE.BODY, SCULPTED_PART_ID.BODY, 0)
  writeVert(1, -1.80, 0.90, 0.92, SCULPTED_BONE.BODY, SCULPTED_PART_ID.BODY, 0)
  writeVert(2, -1.80, 0.85, 0.95, SCULPTED_BONE.BODY, SCULPTED_PART_ID.BODY, 0)
  // Bumper reflector tri (bone 0 initially)
  writeVert(3, -2.41, 0.30, 0.50, SCULPTED_BONE.BODY, SCULPTED_PART_ID.LAMPS_REAR, 2)
  writeVert(4, -2.41, 0.33, 0.58, SCULPTED_BONE.BODY, SCULPTED_PART_ID.LAMPS_REAR, 2)
  writeVert(5, -2.41, 0.30, 0.66, SCULPTED_BONE.BODY, SCULPTED_PART_ID.LAMPS_REAR, 2)
  // Tailgate main lamp tri (bone 0 initially)
  writeVert(6, -2.41, 0.80, 0.42, SCULPTED_BONE.BODY, SCULPTED_PART_ID.LAMPS_REAR, 2)
  writeVert(7, -2.41, 0.86, 0.56, SCULPTED_BONE.BODY, SCULPTED_PART_ID.LAMPS_REAR, 2)
  writeVert(8, -2.41, 0.80, 0.70, SCULPTED_BONE.BODY, SCULPTED_PART_ID.LAMPS_REAR, 2)
  const coarseIdx = Uint32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8])

  const matBytes = SCULPTED_MATERIAL_FLOATS * 4
  const mats = new Float32Array(SCULPTED_MATERIAL_FLOATS)
  mats[0] = 0.5; mats[1] = 0.5; mats[2] = 0.5; mats[3] = 1

  const tierSrcs = [
    { level: 1, geo: resetGeo, idx: baseTier.indices },
    { level: 2, geo: resetGeo, idx: baseTier.indices },
    { level: 3, geo: coarseGeo, idx: coarseIdx },
    { level: 4, geo: coarseGeo, idx: coarseIdx },
  ]
  let rawBytes = matBytes
  const tierHeaders: Record<string, unknown>[] = []
  for (const t of tierSrcs) {
    const geoOffset = rawBytes
    const geoBytes = t.geo.byteLength
    rawBytes += geoBytes
    const idxOffset = rawBytes
    const idxBytes = t.idx.byteLength
    rawBytes += idxBytes
    tierHeaders.push({
      level: t.level,
      vertices: geoBytes / SCULPTED_VERTEX_STRIDE,
      triangles: t.idx.length / 3,
      shadowCount: t.idx.length,
      counts: { exterior: t.idx.length / 3, interior: 0, wheels: 0, glass: 0 },
      geoOffset,
      geoBytes,
      idxOffset,
      idxBytes,
      batches: [{ glass: false, cabin: false, tex: [-1, -1, -1, -1, -1, -1], first: 0, count: t.idx.length }],
    })
  }
  const raw = new Uint8Array(rawBytes)
  raw.set(new Uint8Array(mats.buffer), 0)
  for (let i = 0; i < tierSrcs.length; i++) {
    const th = tierHeaders[i] as { geoOffset: number; idxOffset: number }
    raw.set(new Uint8Array(tierSrcs[i].geo), th.geoOffset)
    raw.set(new Uint8Array(tierSrcs[i].idx.buffer, tierSrcs[i].idx.byteOffset, tierSrcs[i].idx.byteLength), th.idxOffset)
  }
  const deflated = deflateSync(raw)
  const headerJson = new TextEncoder().encode(JSON.stringify({
    format: 'VLOD1',
    name: 'synthetic_rear_lamps',
    materialCount: 1,
    materialBytes: matBytes,
    materialFloats: SCULPTED_MATERIAL_FLOATS,
    pngBytes: 0,
    geoDeflateOffset: 0,
    geoDeflateBytes: deflated.byteLength,
    geoRawBytes: rawBytes,
    rig: rig.slice(0, SCULPTED_BONE_COUNT),
    materials: [{ name: 'Synth', tex: [-1, -1, -1, -1, -1, -1], glass: false, paint: true, cabin: false, opticalRole: 0 }],
    images: [],
    tiers: tierHeaders,
  }))
  const total = 20 + headerJson.byteLength + deflated.byteLength
  const out = new ArrayBuffer(total)
  const dv = new DataView(out)
  const u8 = new Uint8Array(out)
  dv.setUint32(0, 0x444f4c56, true) // 'VLOD'
  dv.setUint32(4, 1, true)
  dv.setUint32(8, total, true)
  dv.setUint32(12, headerJson.byteLength, true)
  dv.setUint32(16, deflated.byteLength, true)
  u8.set(headerJson, 20)
  u8.set(deflated, 20 + headerJson.byteLength)
  return out
}

// ── 1. Synthetic GLB: panel-mounted rear lamps bind to REAR_BUMPER / TAILGATE; body lamps stay on BODY ──
{
  const glb = buildSyntheticRearCarGlb(false)
  const dec = await decodeSculptedGlb(glb, { tierKind: 'hero' })
  assertNoSplitTriangles(dec.geo, dec.indices, 'synthetic GLB')

  assert.deepEqual([...bonesInYRange(dec.geo, 0.28, 0.35, 0.45, 0.70)], [SCULPTED_BONE.PANEL_REAR_BUMPER],
    'right bumper reflector must bind to PANEL_REAR_BUMPER (21)')
  assert.deepEqual([...bonesInYRange(dec.geo, 0.77, 0.89, 0.34, 0.78)], [SCULPTED_BONE.PANEL_TAILGATE],
    'right tailgate taillight must bind to PANEL_TAILGATE (23)')
  assert.deepEqual([...bonesInYRange(dec.geo, 0.92, 0.97, -0.20, 0.20)], [SCULPTED_BONE.PANEL_TAILGATE],
    'center third brake light must bind to PANEL_TAILGATE (23)')
  assert.deepEqual([...bonesInYRange(dec.geo, 0.80, 0.94, 0.88, 0.96)], [SCULPTED_BONE.BODY],
    'body quarter-panel lamp must remain on BODY (0)')
  // Mixed single glTF node splits cleanly by 3D spatial assembly:
  assert.deepEqual([...bonesInYRange(dec.geo, 0.28, 0.35, -0.70, -0.45)], [SCULPTED_BONE.PANEL_REAR_BUMPER],
    'mixed node left bumper reflector must bind to PANEL_REAR_BUMPER (21)')
  assert.deepEqual([...bonesInYRange(dec.geo, 0.77, 0.89, -0.78, -0.34)], [SCULPTED_BONE.PANEL_TAILGATE],
    'mixed node left tailgate taillight must bind to PANEL_TAILGATE (23)')

  // Single-assembly decoded part metadata updates too, while preserving LAMPS_REAR partId & tail role:
  const reflPart = dec.parts.find((p) => p.name === 'Light_tail_BumperReflector')
  const tailPart = dec.parts.find((p) => p.name === 'Light_tail_Main_R')
  const chmslPart = dec.parts.find((p) => p.name === 'Light_tail_CHMSL')
  const bodyLampPart = dec.parts.find((p) => p.name === 'Light_tail_BodyQuarter')
  assert.equal(reflPart?.bone, SCULPTED_BONE.PANEL_REAR_BUMPER)
  assert.equal(reflPart?.partId, SCULPTED_PART_ID.LAMPS_REAR)
  assert.equal(reflPart?.role, 2)
  assert.equal(tailPart?.bone, SCULPTED_BONE.PANEL_TAILGATE)
  assert.equal(tailPart?.partId, SCULPTED_PART_ID.LAMPS_REAR)
  assert.equal(chmslPart?.bone, SCULPTED_BONE.PANEL_TAILGATE)
  assert.equal(bodyLampPart?.bone, SCULPTED_BONE.BODY)

  // Verify rigid articulation: under damaged rearBumper & tailgate, rebound lamps track their panels (< 1 mm drift).
  const pose: HuskCarPose = {
    key: 42,
    pos: [0, 0, 0],
    rot: [0, 0, 0, 1],
    size: [49, 16, 21],
    off: [24.5, 8, 10.5],
    hide: [],
  }
  const intactOut = new Float32Array(SCULPTED_POSE_WORDS)
  const damagedOut = new Float32Array(SCULPTED_POSE_WORDS)
  const detachedOut = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(intactOut, 0, pose, [0, 0, 0], dec.rig, CALIBER_HAWK_PATROL_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [1, 1, 1, 1, 1, 1],
  })
  fillSculptedRig(damagedOut, 0, pose, [0, 0, 0], dec.rig, CALIBER_HAWK_PATROL_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [1, 0.15, 1, 0.15, 1, 1],
  })
  fillSculptedRig(detachedOut, 0, pose, [0, 0, 0], dec.rig, CALIBER_HAWK_PATROL_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [1, 0, 1, 0, 1, 1],
    detachedPanels: (1 << 1) | (1 << 3),
  })
  const xform = (buf: Float32Array, bone: number, p: readonly [number, number, number]): [number, number, number] => {
    const o = bone * 16
    return [
      buf[o] * p[0] + buf[o + 4] * p[1] + buf[o + 8] * p[2] + buf[o + 12],
      buf[o + 1] * p[0] + buf[o + 5] * p[1] + buf[o + 9] * p[2] + buf[o + 13],
      buf[o + 2] * p[0] + buf[o + 6] * p[1] + buf[o + 10] * p[2] + buf[o + 14],
    ]
  }
  // Intact: bone 21 & 23 match BODY identically.
  const pRefl: [number, number, number] = [-2.41, 0.31, 0.58]
  const pTail: [number, number, number] = [-2.41, 0.83, 0.56]
  assert.deepEqual(xform(intactOut, SCULPTED_BONE.PANEL_REAR_BUMPER, pRefl), xform(intactOut, SCULPTED_BONE.BODY, pRefl))
  assert.deepEqual(xform(intactOut, SCULPTED_BONE.PANEL_TAILGATE, pTail), xform(intactOut, SCULPTED_BONE.BODY, pTail))
  // Damaged: bumper droops strictly downward; tailgate lifts strictly upward; rebound lamps carry the exact bone transform.
  const reflBodyY = xform(damagedOut, SCULPTED_BONE.BODY, pRefl)[1]
  const reflBumperY = xform(damagedOut, SCULPTED_BONE.PANEL_REAR_BUMPER, pRefl)[1]
  const tailBodyY = xform(damagedOut, SCULPTED_BONE.BODY, pTail)[1]
  const tailGateY = xform(damagedOut, SCULPTED_BONE.PANEL_TAILGATE, pTail)[1]
  assert.ok(reflBumperY < reflBodyY - 0.5, `damaged rear bumper reflector must droop below body (${reflBumperY} vs ${reflBodyY})`)
  assert.ok(tailGateY > tailBodyY + 0.5, `damaged tailgate taillight must lift above body (${tailGateY} vs ${tailBodyY})`)
  // Detached: bones 21 and 23 are zeroed cleanly so detached lamps never float in mid-air.
  for (const b of [SCULPTED_BONE.PANEL_REAR_BUMPER, SCULPTED_BONE.PANEL_TAILGATE]) {
    let maxAbs = 0
    for (let k = 0; k < 16; k++) maxAbs = Math.max(maxAbs, Math.abs(detachedOut[b * 16 + k]))
    assert.equal(maxAbs, 0, `detached bone ${b} must be zeroed on parent car`)
  }
  ok('synthetic GLB rebinds bumper/tailgate rear lamps cleanly and preserves body-mounted lamps')

  // ── 2. Synthetic VLOD1: L1 binds spatially and propagates consistently to L2..L4 ──
  const vlodBuf = packSyntheticVlod(dec, dec.rig)
  const vlod = await decodeSculptedVlod(vlodBuf)
  for (const tier of vlod.tiers) {
    assertNoSplitTriangles(tier.geo, tier.indices, `synthetic VLOD L${tier.level}`)
    assert.deepEqual([...bonesInYRange(tier.geo, 0.28, 0.35, 0.45, 0.70)], [SCULPTED_BONE.PANEL_REAR_BUMPER],
      `VLOD L${tier.level}: bumper reflector must bind to PANEL_REAR_BUMPER (21)`)
    assert.deepEqual([...bonesInYRange(tier.geo, 0.77, 0.89, 0.34, 0.78)], [SCULPTED_BONE.PANEL_TAILGATE],
      `VLOD L${tier.level}: tailgate lamp must bind to PANEL_TAILGATE (23)`)
  }
  ok('synthetic VLOD1 binds L1 spatially and propagates identically to coarse L2..L4')
}

// ── 3. Coinciding synthetic mesh tie-break preserves BODY ──
{
  const glb = buildSyntheticRearCarGlb(true)
  const dec = await decodeSculptedGlb(glb, { tierKind: 'hero' })
  assert.deepEqual([...bonesInYRange(dec.geo, 0.35, 0.65)], [SCULPTED_BONE.BODY],
    'coinciding BODY/REAR_BUMPER/TAILGATE synthetic meshes must tie-break to BODY (0)')
  ok('coinciding synthetic meshes tie-break cleanly to BODY')
}

// ── 3b. Synthetic split-liftgate SUV regression (stray tailgate gasket + 4 mm seam) ──
{
  const glb = buildSyntheticSplitLiftgateGlb()
  const dec = await decodeSculptedGlb(glb, { tierKind: 'hero' })
  assertNoSplitTriangles(dec.geo, dec.indices, 'synthetic split-liftgate GLB')
  assert.deepEqual([...bonesInAbsZRange(dec.geo, 0.35, 0.63)], [SCULPTED_BONE.PANEL_TAILGATE],
    'split-liftgate inner taillight half must bind to PANEL_TAILGATE (23)')
  assert.deepEqual([...bonesInAbsZRange(dec.geo, 0.632, 0.86)], [SCULPTED_BONE.BODY],
    'split-liftgate outer quarter-panel taillight half must stay on BODY (0) despite stray TAILGATE gasket')
  assert.equal(dec.parts.find((p) => p.name === 'TailLamp.Inner')?.bone, SCULPTED_BONE.PANEL_TAILGATE)
  assert.equal(dec.parts.find((p) => p.name === 'TailLamp.Outer')?.bone, SCULPTED_BONE.BODY)
  ok('synthetic split-liftgate GLB binds inner half to TAILGATE and keeps outer quarter-panel half on BODY')
}

// ── 4. Shipped SF release fleet audit (when staged locally) ──
const pinFile = new URL('../sf/pilot/current.json', import.meta.url)
if (existsSync(pinFile)) {
  const pin = (JSON.parse(readFileSync(pinFile, 'utf8')) as { release?: string }).release
  const carsDir = pin ? join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf', 'releases', pin, 'cars') : ''
  if (carsDir && existsSync(join(carsDir, 'caliber_hawk_patrol.json'))) {
    const loadCar = (id: string) => JSON.parse(readFileSync(join(carsDir, `${id}.json`), 'utf8')) as {
      sculpted?: { hi?: { url: string }; base?: { url: string } }
    }
    const readAb = (p: string): ArrayBuffer => {
      const b = readFileSync(p)
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
    }

    // Caliber Hawk Patrol & Caliber Hawk: lower reflectors/markers/plate lamps -> bone 21; main taillights & CHMSL -> bone 23.
    for (const id of ['caliber_hawk_patrol', 'caliber_hawk']) {
      const rec = loadCar(id)
      const manifest = getSculptedCarManifest(id)!
      const dec = await decodeSculptedGlb(readAb(join(carsDir, rec.sculpted!.hi!.url)), {
        materials: manifest.materials, rig: manifest.rig, display: manifest.display, tierKind: 'hero', plates: manifest.plates,
      })
      assertNoSplitTriangles(dec.geo, dec.indices, `${id} L0`)
      assert.deepEqual([...bonesInYRange(dec.geo, 0.28, 0.35)], [SCULPTED_BONE.PANEL_REAR_BUMPER], `${id} L0 lower bumper reflectors -> bone 21`)
      assert.deepEqual([...bonesInYRange(dec.geo, 0.76, 0.91)], [SCULPTED_BONE.PANEL_TAILGATE], `${id} L0 main taillights -> bone 23`)
      assert.deepEqual([...bonesInYRange(dec.geo, 0.92, 0.96, -0.20, 0.20)], [SCULPTED_BONE.PANEL_TAILGATE], `${id} L0 CHMSL -> bone 23`)
      const vlod = await decodeSculptedVlod(readAb(join(carsDir, rec.sculpted!.base!.url)), { plates: manifest.plates })
      for (const t of vlod.tiers) {
        assertNoSplitTriangles(t.geo, t.indices, `${id} L${t.level}`)
        assert.deepEqual([...bonesInYRange(t.geo, 0.75, 0.92)], [SCULPTED_BONE.PANEL_TAILGATE], `${id} L${t.level} taillights -> bone 23`)
      }
    }

    // SUV (Richter K3): split liftgate taillight — outer quarter-panel half MUST stay on BODY (0),
    // inner liftgate half MUST bind to PANEL_TAILGATE (23) across L0..L3, with 0 split triangles on L0..L4.
    {
      const rec = loadCar('suv')
      const manifest = getSculptedCarManifest('suv')!
      const dec = await decodeSculptedGlb(readAb(join(carsDir, rec.sculpted!.hi!.url)), {
        materials: manifest.materials, rig: manifest.rig, display: manifest.display, tierKind: 'hero', plates: manifest.plates,
      })
      assertNoSplitTriangles(dec.geo, dec.indices, 'suv L0')
      assert.deepEqual([...bonesInAbsZRange(dec.geo, 0.34, 0.62)], [SCULPTED_BONE.PANEL_TAILGATE],
        'suv L0 inner liftgate taillight half must bind to PANEL_TAILGATE (23)')
      assert.deepEqual([...bonesInAbsZRange(dec.geo, 0.64, 0.87)], [SCULPTED_BONE.BODY],
        'suv L0 outer quarter-panel taillight half must stay on BODY (0)')
      for (const p of dec.parts) {
        if (p.partId !== SCULPTED_PART_ID.LAMPS_REAR) continue
        if (/outer/i.test(p.name)) {
          assert.equal(p.bone, SCULPTED_BONE.BODY, `suv L0 part "${p.name}" must stay on BODY (0)`)
        } else if (/inner/i.test(p.name)) {
          assert.equal(p.bone, SCULPTED_BONE.PANEL_TAILGATE, `suv L0 part "${p.name}" must bind to PANEL_TAILGATE (23)`)
        }
      }
      // Verify sprung & detached tailgate rig behavior on suv: inner lamp lifts/hides, outer lamp stays fixed on BODY.
      const suvPose: HuskCarPose = {
        key: 99,
        pos: [0, 0, 0],
        rot: [0, 0, 0, 1],
        size: [47, 17, 20],
        off: [23.5, 8.5, 10],
        hide: [],
      }
      const sprungOut = new Float32Array(SCULPTED_POSE_WORDS)
      const detachedOut = new Float32Array(SCULPTED_POSE_WORDS)
      fillSculptedRig(sprungOut, 0, suvPose, [0, 0, 0], dec.rig, manifest, undefined, 0, null, undefined, 'hero', {
        panelHealth: [1, 1, 1, 0.15, 1, 1],
      })
      fillSculptedRig(detachedOut, 0, suvPose, [0, 0, 0], dec.rig, manifest, undefined, 0, null, undefined, 'hero', {
        panelHealth: [1, 1, 1, 0, 1, 1],
        detachedPanels: 1 << 3,
      })
      // Sprung: bone 23 differs from BODY while bone 0 stays intact; detached: bone 23 is zeroed while bone 0 stays non-zero.
      let sprungDiff = 0
      for (let k = 0; k < 16; k++) {
        sprungDiff = Math.max(sprungDiff, Math.abs(sprungOut[SCULPTED_BONE.PANEL_TAILGATE * 16 + k] - sprungOut[k]))
      }
      assert.ok(sprungDiff > 0.05, `suv sprung tailgate must articulate bone 23 away from BODY (diff=${sprungDiff})`)
      let tgDetachedMax = 0
      let bodyDetachedMax = 0
      for (let k = 0; k < 16; k++) {
        tgDetachedMax = Math.max(tgDetachedMax, Math.abs(detachedOut[SCULPTED_BONE.PANEL_TAILGATE * 16 + k]))
        bodyDetachedMax = Math.max(bodyDetachedMax, Math.abs(detachedOut[k]))
      }
      assert.equal(tgDetachedMax, 0, 'suv detached tailgate zeroes bone 23 (inner lamp hidden cleanly)')
      assert.ok(bodyDetachedMax > 0.5, 'suv detached tailgate keeps BODY bone 0 intact (outer quarter-panel lamp stays seated)')

      const vlod = await decodeSculptedVlod(readAb(join(carsDir, rec.sculpted!.base!.url)), { plates: manifest.plates })
      for (const t of vlod.tiers) {
        assertNoSplitTriangles(t.geo, t.indices, `suv L${t.level}`)
        if (t.level <= 3) {
          assert.deepEqual([...bonesInAbsZRange(t.geo, 0.34, 0.62)], [SCULPTED_BONE.PANEL_TAILGATE],
            `suv L${t.level} inner liftgate taillight half -> bone 23`)
          assert.deepEqual([...bonesInAbsZRange(t.geo, 0.64, 0.87)], [SCULPTED_BONE.BODY],
            `suv L${t.level} outer quarter-panel taillight half -> bone 0`)
        } else {
          // L4 (>450 m) has only 8 coarse triangles straddling into the outer lamp; keep outer triangles on BODY.
          assert.deepEqual([...bonesInAbsZRange(t.geo, 0.71, 0.85)], [SCULPTED_BONE.BODY],
            'suv L4 outer taillight triangles stay on BODY (0)')
        }
      }
    }

    // Paymo & Jager T-Pose: lower bumper reflectors -> bone 21 (L0..L2); main tailgate taillights -> bone 23 (L0..L4).
    for (const id of ['paymo', 'jager_t_pose']) {
      const rec = loadCar(id)
      const manifest = getSculptedCarManifest(id)!
      const dec = await decodeSculptedGlb(readAb(join(carsDir, rec.sculpted!.hi!.url)), {
        materials: manifest.materials, rig: manifest.rig, display: manifest.display, tierKind: 'hero', plates: manifest.plates,
      })
      assertNoSplitTriangles(dec.geo, dec.indices, `${id} L0`)
      assert.deepEqual([...bonesInYRange(dec.geo, 0.30, 0.38)], [SCULPTED_BONE.PANEL_REAR_BUMPER], `${id} L0 lower bumper reflectors -> bone 21`)
      assert.deepEqual([...bonesInYRange(dec.geo, 0.90, 1.06)], [SCULPTED_BONE.PANEL_TAILGATE], `${id} L0 main taillights -> bone 23`)
      const vlod = await decodeSculptedVlod(readAb(join(carsDir, rec.sculpted!.base!.url)), { plates: manifest.plates })
      for (const t of vlod.tiers) {
        assertNoSplitTriangles(t.geo, t.indices, `${id} L${t.level}`)
        const lowBones = bonesInYRange(t.geo, 0.30, 0.38)
        if (lowBones.size > 0) {
          assert.deepEqual([...lowBones], [SCULPTED_BONE.PANEL_REAR_BUMPER], `${id} L${t.level} lower bumper reflectors -> bone 21`)
        }
        assert.deepEqual([...bonesInYRange(t.geo, 0.90, 1.06)], [SCULPTED_BONE.PANEL_TAILGATE], `${id} L${t.level} main taillights -> bone 23`)
      }
    }

    // Steiner: rear lightbar embedded in REAR_BUMPER -> bone 21 (L0..L4); center CHMSL on rear deck -> bone 23 (L0..L1).
    {
      const rec = loadCar('steiner')
      const manifest = getSculptedCarManifest('steiner')!
      const dec = await decodeSculptedGlb(readAb(join(carsDir, rec.sculpted!.hi!.url)), {
        materials: manifest.materials, rig: manifest.rig, display: manifest.display, tierKind: 'hero', plates: manifest.plates,
      })
      assertNoSplitTriangles(dec.geo, dec.indices, 'steiner L0')
      assert.deepEqual([...bonesInYRange(dec.geo, 0.65, 0.81)], [SCULPTED_BONE.PANEL_REAR_BUMPER], 'steiner L0 rear lightbar -> bone 21')
      assert.deepEqual([...bonesInYRange(dec.geo, 0.90, 0.96)], [SCULPTED_BONE.PANEL_TAILGATE], 'steiner L0 CHMSL -> bone 23')
      const vlod = await decodeSculptedVlod(readAb(join(carsDir, rec.sculpted!.base!.url)), { plates: manifest.plates })
      for (const t of vlod.tiers) {
        assertNoSplitTriangles(t.geo, t.indices, `steiner L${t.level}`)
        assert.deepEqual([...bonesInYRange(t.geo, 0.65, 0.81)], [SCULPTED_BONE.PANEL_REAR_BUMPER], `steiner L${t.level} rear lightbar -> bone 21`)
        const chmslBones = bonesInYRange(t.geo, 0.90, 0.96)
        if (chmslBones.size > 0) {
          assert.deepEqual([...chmslBones], [SCULPTED_BONE.PANEL_TAILGATE], `steiner L${t.level} CHMSL -> bone 23`)
        }
      }
    }

    // Valor Duelist: L0 main taillights enclosed inside REAR_BUMPER -> bone 21 (L1..L4 carry no panel partIds in asset).
    {
      const rec = loadCar('valor_duelist')
      const manifest = getSculptedCarManifest('valor_duelist')!
      const dec = await decodeSculptedGlb(readAb(join(carsDir, rec.sculpted!.hi!.url)), {
        materials: manifest.materials, rig: manifest.rig, display: manifest.display, tierKind: 'hero', plates: manifest.plates,
      })
      assertNoSplitTriangles(dec.geo, dec.indices, 'valor_duelist L0')
      assert.deepEqual([...bonesInYRange(dec.geo, 0.75, 0.92)], [SCULPTED_BONE.PANEL_REAR_BUMPER], 'valor_duelist L0 taillights -> bone 21')
    }

    // Hoshi WRT & Toro Furia 6.0: genuinely body-mounted taillights must stay on BODY (bone 0) across L0..L4.
    for (const id of ['hoshi_wrt', 'toro_furia_60']) {
      const rec = loadCar(id)
      const manifest = getSculptedCarManifest(id)!
      const dec = await decodeSculptedGlb(readAb(join(carsDir, rec.sculpted!.hi!.url)), {
        materials: manifest.materials, rig: manifest.rig, display: manifest.display, tierKind: 'hero', plates: manifest.plates,
      })
      assertNoSplitTriangles(dec.geo, dec.indices, `${id} L0`)
      assert.deepEqual([...bonesInYRange(dec.geo, 0.45, 1.10)], [SCULPTED_BONE.BODY], `${id} L0 body-mounted taillights must stay on BODY`)
      const vlod = await decodeSculptedVlod(readAb(join(carsDir, rec.sculpted!.base!.url)), { plates: manifest.plates })
      for (const t of vlod.tiers) {
        assertNoSplitTriangles(t.geo, t.indices, `${id} L${t.level}`)
        assert.deepEqual([...bonesInYRange(t.geo, 0.45, 1.10)], [SCULPTED_BONE.BODY], `${id} L${t.level} body-mounted taillights must stay on BODY`)
      }
    }
    ok('pinned SF release fleet (caliber_hawk_patrol, caliber_hawk, suv, paymo, jager_t_pose, steiner, valor_duelist, hoshi_wrt, toro_furia_60) passes across L0..L4')
  }
}

console.log('rear-panel-lamps ok')
