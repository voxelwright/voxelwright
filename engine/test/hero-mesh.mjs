import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { bakeGlbToCar, readGlb, writeBakedCar } from '../sf/bake-mesh.mjs'
import { HERO_PART_ID, MAX_HERO_PART_ID } from '../page/hero-limits.mjs'
import { HERO_SUBROLE, MAX_HMS_BYTES, MAX_HMS_TRIANGLES, inspectHeroTopology, packHeroMesh, reduceHeroExterior, validateHeroMesh } from '../sf/hero-mesh.mjs'
import { heroMaterialLayer, heroViewEvidence, segmentHeroMesh, HERO_LAYER, HERO_UNKNOWN } from '../sf/hero-segment.mjs'
import { MASK_CLASSES, MASK_ID } from '../sf/asset-masks.mjs'
import { decodeReviewedHeroMask } from '../sf/hero-bake.mjs'
import { heroSilhouette } from '../sf/hero-check.mjs'
import { DEFAULT_RICHTER_GLB } from '../sf/workbench-suites.mjs'
import { unrun } from '../page/runs.ts'
import { readPng, writePng } from '../sf/detail.mjs'

const tetra = [
  [0, 0, 0], [2, 0, 0], [0, 2, 0], [0, 0, 2],
]
const faces = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]]
const corners = faces.flatMap((face) => face.flatMap((id) => tetra[id]))

test('unwelded source attribute corners share geometric topology', () => {
  const indices = Uint32Array.from({ length: 12 }, (_, i) => i)
  const { components, membership } = inspectHeroTopology(Float32Array.from(corners), indices)
  assert.deepEqual(components, [{
    triangles: 4, vertices: 4, edges: 6, invalidEdges: 0, firstTriangle: 0, euler: 2,
  }])
  assert.deepEqual([...membership], [0, 0, 0, 0])
  assert.deepEqual(inspectHeroTopology(Float32Array.from(corners), indices), { components, membership })
  indices[11] = 99
  assert.throws(() => inspectHeroTopology(Float32Array.from(corners), indices), /invalid vertices/)
})

test('mask votes see only the closest face and preserve a single visible badge texel', () => {
  const points = Float32Array.of(0, 0, 1, 2, 0, 1, 0, 2, 1, 0, 0, 2, 2, 0, 2, 0, 2, 2)
  const faces = Uint32Array.of(0, 1, 2, 3, 4, 5)
  const mask = new Uint8Array(16).fill(MASK_ID.GLASS)
  mask[0] = MASK_ID.BADGE
  const evidence = heroViewEvidence(points, faces, [4, 4, 4], 1, { right: { W: 4, H: 4, mask } })
  assert.equal(evidence.views.right.ids[0], 1)
  assert.equal(evidence.votes[HERO_LAYER.GLASS], 0)
  assert.ok(evidence.votes[7 + HERO_LAYER.GLASS] > 0)
  assert.equal(evidence.votes[7 + HERO_LAYER.BADGE_PLATE], 1)
  assert.deepEqual(heroViewEvidence(points, faces, [4, 4, 4], 1, { right: { W: 4, H: 4, mask } }), evidence)
})

test('metadata respects explicit names and transmission without treating alpha as glass', () => {
  assert.equal(heroMaterialLayer({ name: 'Dark rubber', alphaMode: 'BLEND' }, { 'Dark rubber': 'TRIM_MATTE' }), HERO_LAYER.TRIM_MATTE)
  assert.equal(heroMaterialLayer({ alphaMode: 'MASK' }), HERO_UNKNOWN)
  assert.equal(heroMaterialLayer({ alphaMode: 'BLEND' }), HERO_UNKNOWN)
  assert.equal(heroMaterialLayer({ extensions: { KHR_materials_transmission: { transmissionFactor: 1 } } }), HERO_LAYER.GLASS)
})

test('reviewed trim seeds hold against a conflicting glass mask', () => {
  const positions = Float32Array.of(0, 0, 1, 2, 0, 1, 0, 2, 1, 2, 2, 1)
  const indices = Uint32Array.of(0, 1, 2, 2, 1, 3)
  const mask = new Uint8Array(16).fill(MASK_ID.GLASS)
  const input = { positions, indices, size: [4, 4, 4], scale: 1, masks: { right: { W: 4, H: 4, mask } } }
  assert.deepEqual([...segmentHeroMesh(input).labels], [1, 1])
  const withTrim = { ...input, overrides: [{ face: 0, layer: HERO_LAYER.TRIM_MATTE }] }
  const labels = segmentHeroMesh(withTrim).labels
  assert.equal(labels[0], HERO_LAYER.TRIM_MATTE)
  assert.deepEqual(segmentHeroMesh(withTrim).labels, labels)
})

function fixtureGlb() {
  const pos = Buffer.from(Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, -1).buffer)
  const normals = Buffer.from(Float32Array.of(0, 1, 1, 0, 1, 1, 0, 1, 1).buffer)
  const indices = Buffer.from(Uint16Array.of(0, 1, 2).buffer)
  const bin = Buffer.concat([pos, normals, indices, Buffer.alloc(2)])
  const doc = {
    asset: { version: '2.0' },
    scenes: [{ nodes: [0] }],
    nodes: [{ translation: [2, 3, 4], children: [1] }, { mesh: 0, scale: [-2, 3, 4] }],
    meshes: [{ primitives: [
      { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 },
      { attributes: { POSITION: 0, NORMAL: 1 }, material: 1 },
    ] }],
    materials: [{ name: 'Steel' }, { name: 'Glass' }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.length },
      { buffer: 0, byteOffset: pos.length, byteLength: normals.length },
      { buffer: 0, byteOffset: pos.length + normals.length, byteLength: indices.length },
    ],
    accessors: [
      { bufferView: 0, type: 'VEC3', componentType: 5126, count: 3 },
      { bufferView: 1, type: 'VEC3', componentType: 5126, count: 3 },
      { bufferView: 2, type: 'SCALAR', componentType: 5123, count: 3 },
    ],
  }
  const json = JSON.stringify(doc)
  const payload = Buffer.from(json.padEnd(Math.ceil(Buffer.byteLength(json) / 4) * 4))
  const head = Buffer.alloc(20)
  head.write('glTF')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(28 + payload.length + bin.length, 8)
  head.writeUInt32LE(payload.length, 12)
  head.write('JSON', 16)
  const binHead = Buffer.alloc(8)
  binHead.writeUInt32LE(bin.length)
  binHead.write('BIN\0', 4)
  return Buffer.concat([head, payload, binHead, bin])
}

test('optional GLB metadata preserves indexed and unindexed mirrored primitives', () => {
  const bytes = fixtureGlb()
  const { hero, ...legacy } = readGlb(bytes, { hero: true })
  assert.deepEqual(readGlb(bytes), legacy)
  assert.deepEqual([...legacy.indices], [0, 2, 1, 3, 5, 4])
  assert.deepEqual([...legacy.verts.slice(0, 9)], [2, 3, 4, 0, 3, 4, 2, 6, 0])
  assert.deepEqual(hero.primitives, [
    { firstTriangle: 0, triangleCount: 1, material: 0 },
    { firstTriangle: 1, triangleCount: 1, material: 1 },
  ])
  assert.equal(hero.materials[1].material.name, 'Glass')
  assert.ok(Math.abs(hero.normals[1] - 0.8) < 1e-7)
  assert.ok(Math.abs(hero.normals[2] - 0.6) < 1e-7)
})

const mesh = {
  vertices: Float32Array.of(0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1),
  ranges: Uint32Array.of(0, 3, 6, 5),
  tags: Uint8Array.of(6, 0, 5, 0, 6, 0, 5, 0, 6, 0, 5, 0),
  indices: Uint16Array.of(0, 1, 2),
  atlas: new Uint8Array(128 * 128 * 4),
}

test('HMS1 packing is deterministic and rejects corrupt length, index, and detailed chart', () => {
  const bytes = packHeroMesh(mesh)
  assert.deepEqual(packHeroMesh(mesh), bytes)
  validateHeroMesh(bytes)
  const view = new DataView(bytes.buffer)
  assert.equal(view.getUint32(4, true), 32 + 16 + 3 * 20 + 8 + 128 * 128 * 4)
  assert.equal(view.getUint16(48 + 20, true), 0x3c00)
  assert.throws(() => validateHeroMesh(bytes.subarray(0, bytes.length - 1)), /invalid HMS1/)
  view.setUint16(32 + 16 + 3 * 20, 99, true)
  assert.throws(() => validateHeroMesh(bytes), /invalid HMS1/)
  const vertices = mesh.vertices.slice()
  vertices[23] = 0
  assert.throws(() => packHeroMesh({ ...mesh, vertices }), /packing rejected/)
  const overBudgetIndices = new Uint16Array((MAX_HMS_TRIANGLES + 1) * 3)
  for (let i = 0; i < overBudgetIndices.length; i += 3) overBudgetIndices.set(mesh.indices, i)
  const atLimit = overBudgetIndices.subarray(3)
  validateHeroMesh(packHeroMesh({ ...mesh, indices: atLimit, ranges: Uint32Array.of(0, atLimit.length, 6, 5) }))
  assert.throws(() => packHeroMesh({
    ...mesh, indices: overBudgetIndices, ranges: Uint32Array.of(0, overBudgetIndices.length, 6, 5),
  }), /packing rejected/)
  // Part IDs 0..=31 pack and validate; 32+ is rejected.
  for (const part of [0, 1, HERO_PART_ID.LAMPS_REAR, MAX_HERO_PART_ID]) {
    const tagged = packHeroMesh({ ...mesh, tags: Uint8Array.of(6, 0, 5, part, 6, 0, 5, part, 6, 0, 5, part) })
    validateHeroMesh(tagged)
    assert.equal(tagged[32 + 16 + 19], part)
  }
  assert.throws(() => packHeroMesh({
    ...mesh, tags: Uint8Array.of(6, 0, 5, MAX_HERO_PART_ID + 1, 6, 0, 5, MAX_HERO_PART_ID + 1, 6, 0, 5, MAX_HERO_PART_ID + 1),
  }), /packing rejected/)
  const badPart = packHeroMesh(mesh)
  badPart[32 + 16 + 19] = MAX_HERO_PART_ID + 1
  assert.throws(() => validateHeroMesh(badPart), /invalid HMS1/)
})

test('baked manifest publishes its addressed sidecar and refuses an inconsistent descriptor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-hms-'))
  try {
    const heroBytes = packHeroMesh(mesh)
    writeBakedCar(dir, 'test', { name: 'Fixture', variants: [] }, { heroBytes })
    const record = JSON.parse(readFileSync(join(dir, 'test.json')))
    const { version, url, sha256, byteLength } = record.heroMesh
    assert.equal(version, 1)
    assert.equal(byteLength, heroBytes.length)
    assert.equal(url, `${sha256}.hms`)
    assert.equal(createHash('sha256').update(readFileSync(join(dir, url))).digest('hex'), sha256)
    assert.throws(() => writeBakedCar(dir, 'test', { ...record, heroMesh: { ...record.heroMesh, byteLength: 1 } }), /does not match/)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'test.json'))), record)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('paired semantic loops survive a deterministic closed reduction', () => {
  const points = Float32Array.of(0,0,0, 1,0,0, 1,0,1, 0,0,1, 0.5,0.4,0.5, 0.5,-0.4,0.5)
  const indices = Uint32Array.of(0,1,4, 1,2,4, 2,3,4, 3,0,4, 1,0,5, 2,1,5, 3,2,5, 0,3,5)
  const labels = Uint8Array.of(0,0,0,0,1,1,1,1)
  const reduced = reduceHeroExterior(points, indices, labels, 4)
  assert.deepEqual(reduced, reduceHeroExterior(points, indices, labels, 4))
  const topology = inspectHeroTopology(reduced.positions, reduced.indices).components[0]
  assert.equal(topology.euler, 2)
  assert.equal(topology.invalidEdges, 0)
  assert.ok(topology.triangles < 8)
  for (let id=0; id<4; id++) {
    const expected = points.subarray(id*3,id*3+3)
    const at = reduced.positions.findIndex((_,i,p) => i%3===0 && p[i]===expected[0] && p[i+1]===expected[1] && p[i+2]===expected[2])
    assert.ok(at >= 0, 'all sharp seam corners remain fixed')
    const touching = reduced.labels.filter((_,i) => reduced.indices.subarray(i*3,i*3+3).includes(at/3))
    assert.ok(touching.includes(0) && touching.includes(1))
  }
})

test('reviewed full-size masks reject a glass and trim swap', () => {
  const dir = new URL('../sf/masks/suv/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('mask.json', dir)))
  for (const [name, dimensions] of Object.entries(manifest.views)) {
    const png = readFileSync(new URL(`${name}.png`, dir))
    const { W, H, mask } = decodeReviewedHeroMask(name, png, manifest.maskSha256[name])
    assert.deepEqual({ W,H }, dimensions)
    const image = readPng(png)
    const glass = MASK_CLASSES.find(({ id }) => id === MASK_ID.GLASS).rgba
    const trim = MASK_CLASSES.find(({ id }) => id === MASK_ID.TRIM).rgba
    let changes = 0
    for (let i=0; i<mask.length; i++) {
      if (mask[i]===MASK_ID.TRIM) { image.data.set(glass, i*4); changes++ }
      if (mask[i]===MASK_ID.GLASS) { image.data.set(trim, i*4); changes++ }
    }
    assert.ok(changes > 0)
    assert.throws(
      () => decodeReviewedHeroMask(name, writePng(W,H,image.data), manifest.maskSha256[name]),
      /differs from the reviewed sheet/,
    )
  }
})

function assertRearReflectorsMatchMask(bytes, size) {
  const dir = new URL('../sf/masks/suv/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('mask.json', dir)))
  const { mask, W, H } = decodeReviewedHeroMask('rear', readFileSync(new URL('rear.png', dir)), manifest.maskSha256.rear)
  const firstLamp = Math.floor(mask.indexOf(MASK_ID.LAMP) / W)
  assert.ok(firstLamp >= 0, 'reviewed rear mask contains the reflector strip')
  let aboveStrip = firstLamp
  while (aboveStrip < H && mask.subarray(aboveStrip*W,(aboveStrip+1)*W).includes(MASK_ID.LAMP)) aboveStrip++

  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const verts = data.getUint32(8,true)
  const vertexStart = 32 + 16*data.getUint32(16,true)
  const indexStart = vertexStart + 20*verts
  const positions = Float32Array.from({length:verts*3},(_,i) =>
    data.getFloat16(vertexStart + 20*Math.floor(i/3) + 2*(i%3),true))
  const indices = Uint32Array.from({length:data.getUint32(12,true)},(_,i) => data.getUint16(indexStart+2*i,true))
  const { views: { rear } } = heroViewEvidence(positions, indices, size, manifest.projection.scale)
  for (let row = aboveStrip; row < H && !mask.subarray(row*W,(row+1)*W).includes(MASK_ID.LAMP); row++) {
    for (let pixel = row*W; pixel < (row+1)*W; pixel++) {
      const face = rear.ids[pixel]
      if (face === 0xffffffff || mask[pixel] !== MASK_ID.PAINT) continue
      const corner = vertexStart + 20*indices[3*face]
      assert.ok(data.getUint8(corner+16) !== HERO_LAYER.LAMP || data.getUint8(corner+18) !== HERO_SUBROLE.GENERIC,
        `Rear reflector extends onto paint at (${pixel%W}, ${row})`)
    }
  }
}

test('front air dams and intake bevels are satin trim in the reviewed masks', () => {
  const dir = new URL('../sf/masks/suv/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('mask.json', dir)))
  const mask = (view) => decodeReviewedHeroMask(view, readFileSync(new URL(view+'.png', dir)), manifest.maskSha256[view])
  const front = mask('front'), left = mask('left'), right = mask('right')
  const at = ({W,mask}, x,y) => mask[y*W+x]
  // Air curtains, lower intake corners and the centre intake (mirrored pairs), and the curtain seen from the side.
  for (const [x,y] of [[56,80],[303,80],[57,61],[302,61],[140,60],[219,60]]) assert.equal(at(front,x,y), MASK_ID.TRIM)
  assert.equal(at(left,705,80), MASK_ID.TRIM)
  assert.deepEqual(left.mask,right.mask)
})

/**
 * Measures left-vs-right face area across `MID = size[2] * 0.5` for `CHROME_METAL` (3),
 * `TRIM_MATTE` (2), and `LAMP` (4) on front (`x > 0.78 * w`) and rear (`x < 0.22 * w`) faces.
 */
function measureLeftRightMaterialSymmetry(bytes, size) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const verts = data.getUint32(8, true)
  const idxCount = data.getUint32(12, true)
  const vertexStart = 32 + 16 * data.getUint32(16, true)
  const indexStart = vertexStart + 20 * verts
  const midZ = size[2] * 0.5
  const frontCut = size[0] * 0.78
  const rearCut = size[0] * 0.22
  const tracked = [HERO_LAYER.TRIM_MATTE, HERO_LAYER.CHROME_METAL, HERO_LAYER.LAMP]
  const names = { [HERO_LAYER.TRIM_MATTE]: 'TRIM_MATTE', [HERO_LAYER.CHROME_METAL]: 'CHROME_METAL', [HERO_LAYER.LAMP]: 'LAMP' }
  const area = {
    front: Object.fromEntries(tracked.map((l) => [names[l], { left: 0, right: 0 }])),
    rear: Object.fromEntries(tracked.map((l) => [names[l], { left: 0, right: 0 }])),
  }
  const pos = (vIdx) => {
    const o = vertexStart + 20 * vIdx
    return [data.getFloat16(o, true), data.getFloat16(o + 2, true), data.getFloat16(o + 4, true)]
  }
  for (let i = 0; i < idxCount; i += 3) {
    const i0 = data.getUint16(indexStart + 2 * i, true)
    const i1 = data.getUint16(indexStart + 2 * (i + 1), true)
    const i2 = data.getUint16(indexStart + 2 * (i + 2), true)
    const o0 = vertexStart + 20 * i0
    const layer = data.getUint8(o0 + 16)
    const part = data.getUint8(o0 + 19)
    if (!names[layer] || part === HERO_PART_ID.ENGINE_BAY || part === HERO_PART_ID.COCKPIT) continue
    const a = pos(i0), b = pos(i1), c = pos(i2)
    const cx = (a[0] + b[0] + c[0]) / 3
    const zone = cx > frontCut ? 'front' : cx < rearCut ? 'rear' : null
    if (!zone) continue
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    const triArea = 0.5 * Math.hypot(
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    )
    if (!(triArea > 0)) continue
    const cz = (a[2] + b[2] + c[2]) / 3
    const bucket = area[zone][names[layer]]
    if (Math.abs(cz - midZ) < 0.05) {
      bucket.left += triArea * 0.5
      bucket.right += triArea * 0.5
    } else if (cz < midZ) {
      bucket.left += triArea
    } else {
      bucket.right += triArea
    }
  }
  const summary = {}
  for (const zone of ['front', 'rear']) {
    summary[zone] = {}
    for (const key of Object.keys(area[zone])) {
      const { left, right } = area[zone][key]
      const peak = Math.max(left, right)
      const imbalance = peak > 1e-6 ? Math.abs(left - right) / peak : 0
      summary[zone][key] = { left: +left.toFixed(2), right: +right.toFixed(2), imbalance: +imbalance.toFixed(4) }
    }
  }
  return summary
}

test('non-bypassable 5-view silhouette fidelity and front/rear material symmetry gates reject defects', () => {
  // 1. Silhouette gate must pass exact match (0.0 <= 0.5) and fail a > 0.5 cell protrusion.
  const boxVerts = Float32Array.of(
    2, 2, 2, 10, 2, 2, 10, 10, 2, 2, 10, 2,
    2, 2, 10, 10, 2, 10, 10, 10, 10, 2, 10, 10,
  )
  const boxIdx = Uint32Array.of(
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
  )
  const exactSil = heroSilhouette({ positions: boxVerts, indices: boxIdx }, { positions: boxVerts, indices: boxIdx }, [12, 12, 12])
  assert.ok(Object.values(exactSil).every((e) => e <= 0.5), `exact silhouette passes: ${JSON.stringify(exactSil)}`)
  const shifted = Float32Array.from(boxVerts)
  for (let i = 0; i < shifted.length; i += 3) if (shifted[i] === 10) shifted[i] = 11.2
  const badSil = heroSilhouette({ positions: boxVerts, indices: boxIdx }, { positions: shifted, indices: boxIdx }, [12, 12, 12])
  assert.ok(Math.max(...Object.values(badSil)) > 0.5, `> 0.5-cell protrusion fails silhouette gate: ${JSON.stringify(badSil)}`)

  // 2. Symmetry gate must pass balanced front chrome and reject a one-sided asymmetric chrome slat (> 8%).
  const makePair = (rightSpan) => {
    const v = Float32Array.of(
      // Left front chrome quad (x=18, z=2..4)
      18, 4, 2, 1, 0, 0, 0, 0,  18, 8, 2, 1, 0, 0, 0, 1,  18, 8, 4, 1, 0, 0, 1, 1,  18, 4, 4, 1, 0, 0, 1, 0,
      // Right front chrome quad (x=18, z=6..6+rightSpan)
      18, 4, 6, 1, 0, 0, 0, 0,  18, 8, 6, 1, 0, 0, 0, 1,  18, 8, 6 + rightSpan, 1, 0, 0, 1, 1,  18, 4, 6 + rightSpan, 1, 0, 0, 1, 0,
    )
    const t = Uint8Array.from({ length: 8 * 4 }, (_, k) => (k % 4 === 0 ? HERO_LAYER.CHROME_METAL : 0))
    const idx = Uint16Array.of(0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7)
    return packHeroMesh({ vertices: v, tags: t, ranges: Uint32Array.of(0, idx.length, HERO_LAYER.CHROME_METAL, 0), indices: idx, atlas: new Uint8Array(128 * 128 * 4) })
  }
  const sym = measureLeftRightMaterialSymmetry(makePair(2), [20, 12, 10])
  assert.ok(sym.front.CHROME_METAL.imbalance <= 0.08, `symmetric pair passes: ${JSON.stringify(sym.front.CHROME_METAL)}`)
  const asym = measureLeftRightMaterialSymmetry(makePair(3.2), [20, 12, 10])
  assert.ok(asym.front.CHROME_METAL.imbalance > 0.08, `asymmetric chrome slat fails gate: ${JSON.stringify(asym.front.CHROME_METAL)}`)
})

const opt = process.argv.indexOf('--glb')
const path = opt < 0 ? (existsSync(DEFAULT_RICHTER_GLB) ? DEFAULT_RICHTER_GLB : null) : process.argv[opt + 1]
const available = Boolean(path && existsSync(path))
test('Richter K3 publishes a bounded HMS1 from its reviewed body and four wheels', { skip: available ? false : 'real-asset check unavailable without --glb' }, (t) => {
  const bake = bakeGlbToCar({
    glbPath: path, id: 'suv', hero: true, cabin: 'suv', long: 184, pad: 2,
    fitTall: 0.357, fitWide: 0.4013, bilateralIters: 5, panoramicRoof: false,
  })
  assert.ok(bake.heroBytes, 'the supplied GLB must match the reviewed fingerprint')
  const { hero } = bake.stats
  t.diagnostic(JSON.stringify(hero))
  validateHeroMesh(bake.heroBytes)
  assert.equal(hero.source, 'curve-sliced')
  const packed = new DataView(bake.heroBytes.buffer, bake.heroBytes.byteOffset, bake.heroBytes.byteLength)
  const vertices = packed.getUint32(8,true), first = 32 + 16*packed.getUint32(16,true)
  const seenParts = new Set()
  for (let i=0; i<vertices; i++) {
    const part = packed.getUint8(first + 20*i + 19)
    assert.ok(part >= 0 && part <= MAX_HERO_PART_ID, `vertex ${i} part ${part} outside 0..${MAX_HERO_PART_ID}`)
    seenParts.add(part)
  }
  for (let part = 0; part <= HERO_PART_ID.FENDER_FR; part++) {
    assert.ok(seenParts.has(part), `missing authored partId ${part}`)
    assert.ok(hero.parts[part] > 0, `empty triangle count for partId ${part}`)
  }
  assert.ok(bake.record.looks.every(({ palette }) => !palette.includes(1292)), 'all looks avoid the reserved steel kind')
  assertRearReflectorsMatchMask(bake.heroBytes, bake.record.looks[0].size)
  assert.ok(hero.byteLength <= MAX_HMS_BYTES)
  assert.ok(hero.immutableBytes <= MAX_HMS_BYTES)
  assert.ok(hero.triangles >= 12_000 && hero.triangles <= MAX_HMS_TRIANGLES)
  assert.ok(hero.layers.every(({ triangles }) => triangles > 0))
  assert.deepEqual(hero.components.map(({ triangles }) => triangles), [321786, 140, 140, 140, 140])
  assert.ok(hero.components.every(({ invalidEdges }) => invalidEdges === 0))
  assert.equal(hero.cabin.rays, 234)
  assert.equal(hero.cabin.clear, hero.cabin.rays)
  assert.equal(hero.cabin.panesClear, 8)
  assert.equal(hero.cabin.joins, 7)
  assert.deepEqual([hero.cabin.clear40Cm, hero.cabin.rays40Cm], [117,117])
  assert.deepEqual([hero.cabin.clearEye, hero.cabin.raysEye], [117,117])
  assert.ok(hero.cabin.enclosed)
  const roles = new Set(bake.record.heroCharts.map(([, role]) => role))
  for (const role of [1,2,3,4,5,7,8,9]) assert.ok(roles.has(role), `missing HMS1 subrole ${role}`)
  const maxSilErr = Math.max(...Object.values(hero.silhouette))
  assert.ok(maxSilErr <= 0.5, `five-view silhouette distance ${maxSilErr} exceeds 0.5 (${JSON.stringify(hero.silhouette)})`)
  assert.ok(hero.deform.deformedSurface <= 0.5, 'crashed-fl surface distance')
  // Front/Rear Left-Right Material Symmetry Gate (<= 8% relative imbalance across MID).
  const symmetry = measureLeftRightMaterialSymmetry(bake.heroBytes, bake.record.looks[0].size)
  t.diagnostic(`symmetry=${JSON.stringify(symmetry)}`)
  for (const zone of ['front', 'rear']) {
    for (const mat of ['CHROME_METAL', 'TRIM_MATTE', 'LAMP']) {
      const m = symmetry[zone][mat]
      assert.ok(
        m.imbalance <= 0.08,
        `${zone} ${mat} left/right imbalance ${(m.imbalance * 100).toFixed(2)}% exceeds 8% (left=${m.left}, right=${m.right})`,
      )
    }
  }
  assert.equal(bake.record.looks[1].per, 9, 'close cockpit uses finer steering rim samples')
  const { encoding, low, size, bits } = bake.record.mechanical
  assert.equal(encoding, 'deflate-z-bitset')
  const owned = inflateRawSync(Buffer.from(bits,'base64'))
  const [w,h,d] = bake.record.looks[0].size
  const cells = unrun(bake.record.looks[0].runs, w*h*d, bake.record.looks[0].palette)
  for (const [x,y,z] of [[24,55,66],[24,57,65],[21,52,68]]) {
    assert.notEqual(cells[x + w*(z + d*y)], 2316, 'rear pane sightline clears voxel pillar steel')
  }
  const row = Math.ceil(size[2]/8)
  assert.equal(owned.length,size[0]*size[1]*row)
  let count = 0
  for (let x=0; x<size[0]; x++) for (let y=0; y<size[1]; y++) for (let z=0; z<size[2]; z++) {
    if (!(owned[(x*size[1]+y)*row + (z>>3)] & (1<<(z%8)))) continue
    const at = x+low[0] + w * (z+low[2] + d*(y+low[1]))
    assert.ok(cells[at] && cells[at]!==1292)
    count++
  }
  assert.equal(count,bake.stats.chassisCells)
})
