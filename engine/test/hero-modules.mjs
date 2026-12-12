// Independent hero sub-mesh buffers, LOD rules, the hero rim centre and bake-time panel rim flanges (#584).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HERO_ALL_PARTS, HERO_FLAG_ALBEDO_ATLAS, HERO_FLAG_DOUBLE_SIDED, HERO_PART_ID, MODULAR_PART_START } from '../page/hero-limits.mjs'
import { buildWheelMesh, decodeRimMesh } from '../page/wheels.ts'
import { wheelLook } from '../page/wheel-spec.ts'
import { computeHeroSubMeshVisible, hasHeroCockpit, hasHeroEngineBay, HERO_DAY_TAIL_LIFT, HERO_LOD1_DIST, heroEyeDist, heroFaceCovered, heroInstance, heroRearLamp, heroSubMeshInstances, parseHeroSubMeshes, releaseWornHero, selectHeroSkin, vehicleHero } from '../page/hero-vehicle.ts'
import { anchoredPixels, computeCarPlayScreenLocal, DASH_REACH, DASH_SETBACK, dashStation } from '../page/carplay.ts'
import { assertEyeBehindWindscreen, computeCabinSeatsAndEye, EYE_FOOT_FLOOR, EYE_FOOT_MIN, EYE_FOOT_TARGET, runsOf, writeBakedCar } from '../sf/bake-mesh.mjs'
import { writePng } from '../sf/detail.mjs'
import { bakeHeroRimCenter, bakeHeroSubMesh, clusterDecimate, cockpitScreenClearance, heroMeshTriangles } from '../sf/hero-modules.mjs'
import { heroModulesHaveCockpit, resolveHeroModules } from '../sf/hero-bake.mjs'
import { richterK3Modules } from '../sf/cars/richter-k3-cuts.mjs'
import { HERO_VEHICLES } from '../sf/hero-vehicles.mjs'
import { decodeMesh, HERO_GPU_FLAG_BASELINE_SUPPORTED, HERO_SHADER, heroSurfaceMaskOn, heroSurfaceOccupancy, loadSurfaceMask, markBaselineSupported, PHONE_SURFACE_MASK_SIDE, setHeroSurfaceMask, setHeroSurfaceMaskTier, surfaceMaskLevels } from '../page/hero-mesh.ts'
import { buildHeroPanelRims, HERO_RIM_PART_MASK, inspectHeroTopology, packHeroMesh, validateHeroMesh } from '../sf/hero-mesh.mjs'
import { boltOnIslands, CABIN_TUCK, CABIN_TUCK_MAX, fairNormals, GLASS_FAIRING, heroShutLines, hiddenSurfaceFaces, MASK_EDGE_COARSE, MASK_SHUT_MIN_SPAN, MASK_TRIM_BAND, maskTrim, pruneMaskSpecks, SHUT_HALF_WIDTH, shutLineCoverage, shutMaskValues, triangleDistance, tuckHeroCabin } from '../sf/hero-atlas.mjs'

/** Minimal GLB: one mesh, one primitive per material range, optional UVs and base / metal-rough PNGs. */
function glb({ positions, indices, uvs = null, materials = [{ name: 'Leather' }], ranges = null, base = null, mr = null }) {
  const chunks = [], views = [], accessors = []
  const add = (bytes, accessor) => {
    const offset = chunks.reduce((n, b) => n + b.length, 0)
    const padded = Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4)])
    chunks.push(padded)
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length })
    if (accessor) accessors.push({ bufferView: views.length - 1, ...accessor })
    return accessors.length - 1
  }
  const pos = add(Buffer.from(Float32Array.from(positions).buffer), { type: 'VEC3', componentType: 5126, count: positions.length / 3 })
  const uv = uvs ? add(Buffer.from(Float32Array.from(uvs).buffer), { type: 'VEC2', componentType: 5126, count: uvs.length / 2 }) : undefined
  const spans = ranges ?? [[0, indices.length / 3, 0]]
  const primitives = spans.map(([first, count, material]) => ({
    attributes: { POSITION: pos, ...(uv !== undefined ? { TEXCOORD_0: uv } : {}) },
    indices: add(Buffer.from(Uint32Array.from(indices.slice(first * 3, (first + count) * 3)).buffer), { type: 'SCALAR', componentType: 5125, count: count * 3 }),
    material,
  }))
  const images = [], textures = []
  for (const png of [base, mr]) {
    if (!png) continue
    add(png)
    images.push({ bufferView: views.length - 1, mimeType: 'image/png' })
    textures.push({ source: images.length - 1 })
  }
  const pbr = {}
  if (base) pbr.baseColorTexture = { index: 0 }
  if (mr) pbr.metallicRoughnessTexture = { index: base ? 1 : 0 }
  const bin = Buffer.concat(chunks)
  const doc = {
    asset: { version: '2.0' }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives }],
    materials: materials.map((m, i) => ({ ...m, ...(i === 0 ? { pbrMetallicRoughness: pbr } : {}) })),
    buffers: [{ byteLength: bin.length }], bufferViews: views, accessors, images, textures,
  }
  const json = Buffer.from(JSON.stringify(doc).padEnd(Math.ceil(Buffer.byteLength(JSON.stringify(doc)) / 4) * 4))
  const head = Buffer.alloc(20)
  head.write('glTF'); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + json.length + bin.length, 8)
  head.writeUInt32LE(json.length, 12); head.write('JSON', 16)
  const binHead = Buffer.alloc(8)
  binHead.writeUInt32LE(bin.length); binHead.write('BIN\0', 4)
  return Buffer.concat([head, json, binHead, bin])
}

/** Closed, welded, outward-wound subdivided box of side `size` centred on the origin. */
function closedBox(n, size = 2) {
  const positions = [], indices = [], ids = new Map()
  const vid = (x, y, z) => {
    const key = `${x},${y},${z}`
    if (!ids.has(key)) { ids.set(key, positions.length / 3); positions.push((x / n - 0.5) * size, (y / n - 0.5) * size, (z / n - 0.5) * size) }
    return ids.get(key)
  }
  const quad = (a, b, c, d) => indices.push(a, b, c, a, c, d)
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    quad(vid(i, j, n), vid(i + 1, j, n), vid(i + 1, j + 1, n), vid(i, j + 1, n))
    quad(vid(i, j, 0), vid(i, j + 1, 0), vid(i + 1, j + 1, 0), vid(i + 1, j, 0))
    quad(vid(i, n, j), vid(i, n, j + 1), vid(i + 1, n, j + 1), vid(i + 1, n, j))
    quad(vid(i, 0, j), vid(i + 1, 0, j), vid(i + 1, 0, j + 1), vid(i, 0, j + 1))
    quad(vid(n, i, j), vid(n, i + 1, j), vid(n, i + 1, j + 1), vid(n, i, j + 1))
    quad(vid(0, i, j), vid(0, i, j + 1), vid(0, i + 1, j + 1), vid(0, i + 1, j))
  }
  return { positions, indices }
}

/** Decode the parts of an HMS1 payload the tests check: per-vertex positions and tags, and its triangles. */
function readHms(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const vertices = view.getUint32(8, true), indexCount = view.getUint32(12, true), ranges = view.getUint32(16, true)
  const first = 32 + ranges * 16, indexAt = first + vertices * 20
  const verts = Array.from({ length: vertices }, (_, i) => ({
    p: [0, 2, 4].map((k) => view.getFloat16(first + i * 20 + k, true)),
    tags: [16, 17, 18, 19].map((k) => view.getUint8(first + i * 20 + k)),
  }))
  const tris = Array.from({ length: indexCount / 3 }, (_, t) => [0, 1, 2].map((k) => view.getUint16(indexAt + (t * 3 + k) * 2, true)))
  return { verts, tris }
}

const triNormal = (verts, [a, b, c]) => {
  const [pa, pb, pc] = [a, b, c].map((i) => verts[i].p)
  const e = pb.map((x, i) => x - pa[i]), g = pc.map((x, i) => x - pa[i])
  return [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]]
}

test('running tail lamps are lifted by day and unchanged at night; brakes stay well above them (#810)', () => {
  const running = 0.23
  const day = heroRearLamp(0, 0, running, 0)
  const night = heroRearLamp(0, 0, running, 1)
  assert.ok(Math.abs(day - running * (1 + HERO_DAY_TAIL_LIFT)) < 1e-9, `day running ${day}`)
  assert.ok(Math.abs(night - (running + 0.18)) < 1e-9, `night running ${night} is what it was before #810`)
  assert.ok(day <= night + 1e-9, `day running (${day}) is no brighter than night running (${night})`)
  assert.ok(heroRearLamp(1, 0, running, 0) >= 2.5 * day, 'a brake by day reads clearly over the running tails')
  assert.ok(heroRearLamp(0, 0, running, 1.8) >= night, 'high beams do not dim the tails')
  assert.equal(heroRearLamp(0, 0, 0, 0), 0, 'a charred car (no running lamps) stays dark')
})

test('buildHeroPanelRims emits double-sided TRIM_MATTE flanges on masked panel borders only', () => {
  const { positions, indices } = closedBox(4, 8)
  const exterior = { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) }
  // The left half (x < 0) is the hood; the rest is body.
  exterior.parts = Uint8Array.from({ length: indices.length / 3 }, (_, f) => {
    const cx = [0, 1, 2].reduce((s, k) => s + positions[indices[f * 3 + k] * 3], 0) / 3
    return cx < 0 ? HERO_PART_ID.HOOD : HERO_PART_ID.BODY
  })
  const before = Buffer.from(exterior.positions.buffer).toString('hex')
  const rims = buildHeroPanelRims(exterior)
  assert.equal(Buffer.from(exterior.positions.buffer).toString('hex'), before, 'the exterior is only read')
  assert.equal(inspectHeroTopology(exterior.positions, exterior.indices).components[0].euler, 2)
  assert.equal(rims.triangles.length, 32, '16 seam edges, two triangles each')
  assert.equal(rims.vertices.length, 32, 'ring vertices shared per (vertex, part)')
  assert.ok(rims.vertices.every((v) => v.layer === 2 && v.flags === 4 && v.part === HERO_PART_ID.HOOD))
  for (const { ids } of rims.triangles) {
    const n = triNormal(rims.vertices, ids)
    assert.ok(n[0] > 0, 'each flange faces away from the hood, toward the body')
  }
  assert.ok(rims.vertices.every((v) => v.p.every((c) => Math.abs(c) < 4)), 'flanges tuck under the surface')
  assert.deepEqual(buildHeroPanelRims(exterior), rims, 'deterministic')
  assert.equal(buildHeroPanelRims(exterior, { partMask: 1 << HERO_PART_ID.DOOR_FL }), null)
  assert.throws(() => buildHeroPanelRims(exterior, { depth: 0.01, inset: 0.08 }), /rejected/)
  assert.throws(() => buildHeroPanelRims({ ...exterior, parts: undefined }), /per-face parts/)
  assert.ok((HERO_RIM_PART_MASK & (1 << HERO_PART_ID.BODY)) === 0 && (HERO_RIM_PART_MASK & (1 << HERO_PART_ID.FENDER_FR)) !== 0)
})

const SEAT_BOX = [100, 120, 10, 30, 10, 26]

test('bakeHeroSubMesh packs an independent HMS1 buffer, reduces by QEM and mirrors across z', () => {
  const box = closedBox(24, 2)
  // Translate so the model is off-centre in z, which a mirror must reflect.
  const bytes = glb({ ...box, materials: [{ name: 'Leather' }] })
  const left = bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'seat-fl', box: SEAT_BOX, targetTris: 1200, visibility: 'cabin', maxDistCells: 80 })
  const right = bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'seat-fr', box: SEAT_BOX, targetTris: 1200, mirrorZ: 45, visibility: 'cabin' })
  assert.equal(box.indices.length / 3, 6912)
  assert.equal(left.stats.method, 'qem')
  assert.ok(left.stats.triangles <= 1200 && left.stats.triangles > 100, JSON.stringify(left.stats))
  validateHeroMesh(left.bytes)
  validateHeroMesh(right.bytes)
  assert.deepEqual([left.slot, left.id, left.visibility, left.maxDistCells], ['cockpit', 'seat-fl', 'cabin', 80])
  const l = readHms(left.bytes), r = readHms(right.bytes)
  assert.ok(l.verts.every(({ tags }) => tags[0] === 2 && tags[1] === 4 && tags[2] === 0 && tags[3] === MODULAR_PART_START))
  const zs = (h) => h.verts.map((v) => v.p[2])
  const ys = (h) => h.verts.map((v) => v.p[1])
  assert.ok(Math.min(...zs(l)) >= SEAT_BOX[4] - 0.05 && Math.max(...zs(l)) <= SEAT_BOX[5] + 0.05, 'fits the box in z')
  assert.ok(Math.abs(Math.min(...ys(l)) - SEAT_BOX[2]) < 0.05, 'rests on y0')
  assert.ok(Math.abs(Math.min(...zs(r)) - (90 - SEAT_BOX[5])) < 0.06 && Math.abs(Math.max(...zs(r)) - (90 - SEAT_BOX[4])) < 0.06, 'reflected across z = 45')
  // Winding stays outward after the reflection: every face normal points away from the box centre.
  for (const h of [l, r]) {
    const centre = [0, 1, 2].map((k) => h.verts.reduce((s, v) => s + v.p[k], 0) / h.verts.length)
    const outward = h.tris.filter((t) => {
      const n = triNormal(h.verts, t)
      const c = [0, 1, 2].map((k) => t.reduce((s, i) => s + h.verts[i].p[k], 0) / 3 - centre[k])
      return n[0] * c[0] + n[1] * c[1] + n[2] * c[2] > 0
    }).length
    assert.ok(outward / h.tris.length > 0.98, `outward winding ${outward}/${h.tris.length}`)
  }
  assert.deepEqual(bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'seat-fl', box: SEAT_BOX, targetTris: 1200 }).bytes, left.bytes, 'deterministic')
  assert.throws(() => bakeHeroSubMesh(bytes, { slot: 'wing', id: 'x', box: SEAT_BOX }), /slot/)
  assert.throws(() => bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'x', box: [1, 0, 0, 1, 0, 1] }), /box/)
})

test('bakeHeroSubMesh falls back to cluster decimation on a non-manifold soup and classifies layers by material', () => {
  // A fan of 3000 intersecting, duplicated and open strips: no QEM can take it.
  const positions = [], indices = []
  for (let i = 0; i < 1500; i++) {
    const a = i * 0.004, base = positions.length / 3
    positions.push(Math.cos(a), 0, Math.sin(a), Math.cos(a), 1, Math.sin(a), Math.cos(a + 0.5) * 0.5, 0.5, Math.sin(a + 0.5) * 0.5, 0, 0.5, 0)
    indices.push(base, base + 1, base + 2, base, base + 3, base + 1)
  }
  const bytes = glb({ positions, indices, materials: [{ name: 'Dash plastic' }, { name: 'Chrome trim' }], ranges: [[0, 2000, 0], [2000, 1000, 1]] })
  const dash = bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'dash', box: [140, 160, 20, 40, 20, 70], targetTris: 600 })
  assert.equal(dash.stats.method, 'cluster')
  assert.ok(dash.stats.triangles <= 600 && dash.stats.triangles > 50, JSON.stringify(dash.stats))
  validateHeroMesh(dash.bytes)
  const layers = new Set(readHms(dash.bytes).verts.map((v) => v.tags[0]))
  assert.deepEqual([...layers].sort(), [2, 3], 'matte dash and chrome trim survive as their own layers')
  const cluster = clusterDecimate(Float32Array.from(positions), Uint32Array.from(indices), new Uint8Array(indices.length / 3), 200)
  assert.ok(cluster.indices.length / 3 <= 200)
  assert.deepEqual(clusterDecimate(Float32Array.from(positions), Uint32Array.from(indices), new Uint8Array(indices.length / 3), 200), cluster)
})

test('writeBakedCar publishes heroSubMeshes sidecars, omits an empty list and checks existing ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-sub-'))
  try {
    const box = closedBox(4, 2)
    const sub = bakeHeroSubMesh(glb(box), { slot: 'engineBay', id: 'engine-i6', box: [150, 175, 14, 30, 30, 60], visibility: 'engineBay' })
    const mesh = { vertices: Float32Array.of(0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1),
      ranges: Uint32Array.of(0, 3, 6, 5), tags: Uint8Array.of(6, 0, 5, 0, 6, 0, 5, 0, 6, 0, 5, 0), indices: Uint16Array.of(0, 1, 2), atlas: new Uint8Array(128 * 128 * 4) }
    const heroBytes = packHeroMesh(mesh)
    const transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]
    writeBakedCar(dir, 'car', { name: 'Fixture', variants: [] }, { heroBytes, heroSubMeshes: [{ ...sub, transform }] })
    const record = JSON.parse(readFileSync(join(dir, 'car.json')))
    assert.equal(record.heroSubMeshes.length, 1)
    const [entry] = record.heroSubMeshes
    assert.deepEqual([entry.slot, entry.id, entry.visibility, entry.transform], ['engineBay', 'engine-i6', 'engineBay', transform])
    const sha = createHash('sha256').update(sub.bytes).digest('hex')
    assert.deepEqual(entry.descriptor, { version: 1, url: `${sha}.hms`, sha256: sha, byteLength: sub.bytes.length })
    assert.deepEqual(readFileSync(join(dir, entry.descriptor.url)), Buffer.from(sub.bytes))
    assert.notEqual(entry.descriptor.sha256, record.heroMesh.sha256, 'independent of the exterior buffer')
    writeBakedCar(dir, 'car', record)
    assert.throws(() => writeBakedCar(dir, 'car', { ...record, heroSubMeshes: [{ ...entry, descriptor: { ...entry.descriptor, byteLength: 3 } }] }), /does not match/)
    assert.throws(() => writeBakedCar(dir, 'car2', { name: 'x', variants: [] }, { heroBytes, heroSubMeshes: [sub, sub] }), /duplicate/)
    writeBakedCar(dir, 'car3', { name: 'x', variants: [], heroSubMeshes: [entry] }, { heroBytes, heroSubMeshes: [] })
    assert.equal(JSON.parse(readFileSync(join(dir, 'car3.json'))).heroSubMeshes, undefined, 'an empty list is omitted')

    // The page resolves each sidecar beside the record and refuses malformed entries.
    globalThis.location ??= { href: 'http://localhost/' }
    const hero = vehicleHero(record, 'http://localhost/cars/car.json')
    assert.equal(hero.subMeshes[0].descriptor.url, `http://localhost/cars/${sha}.hms`)
    assert.deepEqual(hero.subMeshes[0].transform, transform)
    assert.equal(vehicleHero({ heroMesh: record.heroMesh }, 'http://localhost/cars/car.json').subMeshes, undefined)
    const base = new URL('http://localhost/cars/car.json')
    for (const bad of [{}, [{ ...entry, slot: 'roof' }], [{ ...entry, transform: [1, 2] }], [{ ...entry, descriptor: { ...entry.descriptor, url: 'x.hms' } }], [entry, entry], [{ ...entry, maxDistCells: -1 }]]) {
      assert.throws(() => parseHeroSubMeshes(bad, base, 'car.json'), /Invalid heroSubMeshes/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeHeroSubMeshVisible and heroSubMeshInstances follow the LOD rules and the parent pose', () => {
  const lod = { cameraDistCells: 200, insideCabin: false, hoodOpen: false, doorsOpen: false, slicedOrWreck: false }
  const bay = { visibility: 'engineBay' }, cabin = { visibility: 'cabin' }, always = {}, far = { maxDistCells: 150 }
  assert.equal(computeHeroSubMeshVisible(bay, lod), false)
  assert.equal(computeHeroSubMeshVisible(bay, { ...lod, cameraDistCells: 1 }), false, 'distance never opens the bay')
  assert.equal(computeHeroSubMeshVisible(bay, { ...lod, hoodOpen: true }), true)
  assert.equal(computeHeroSubMeshVisible(bay, { ...lod, slicedOrWreck: true }), true)
  assert.equal(computeHeroSubMeshVisible(cabin, lod), true, 'a cabin shows through see-through glass (#1214)')
  assert.equal(computeHeroSubMeshVisible(cabin, { ...lod, cameraDistCells: HERO_LOD1_DIST }), true)
  assert.equal(computeHeroSubMeshVisible(cabin, { ...lod, cameraDistCells: HERO_LOD1_DIST + 1 }), false)
  assert.equal(computeHeroSubMeshVisible({ ...cabin, maxDistCells: 120 }, { ...lod, cameraDistCells: 110 }), true)
  assert.equal(computeHeroSubMeshVisible(cabin, { ...lod, insideCabin: true }), true)
  assert.equal(computeHeroSubMeshVisible(cabin, { ...lod, doorsOpen: true }), true)
  assert.equal(computeHeroSubMeshVisible(always, { ...lod, cameraDistCells: 1e6 }), true)
  assert.equal(computeHeroSubMeshVisible(far, lod), false)
  assert.equal(computeHeroSubMeshVisible(far, { ...lod, cameraDistCells: 150 }), true)

  const released = []
  const skin = (id) => ({ id, release: () => released.push(id) })
  const subs = [
    { sub: { slot: 'cockpit', id: 'dash', visibility: 'cabin' }, skin: skin('dash') },
    { sub: { slot: 'engineBay', id: 'engine', visibility: 'engineBay', transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] }, skin: skin('engine') },
  ]
  const planes = []
  const piece = {
    cell: 0.25, rot: [0, 0, 0, 1], pos: [100, 10, 100], born: { com: [0, 0, 0], size: [10, 10, 10] },
    deform: { impactCount: 0 },
    hero: { skin: skin('body'), subs, original: {}, front: 0, planes, tint: [1, 0, 0, 1], partMask: HERO_ALL_PARTS },
  }
  const at = (eye, more = {}) => heroSubMeshInstances(piece, [0, 0, 0], { eye, ...more })
  assert.deepEqual(at([100, 10, 400]).map((i) => i.skin.id), [], 'far away, closed: nothing')
  const near = at([100, 10, 120])
  assert.deepEqual(near.map((i) => i.skin.id), ['dash'])
  assert.equal(near[0].cabin, true, 'a cabin sub is marked, so the frame drops it behind opaque glass (#1214)')
  assert.equal(near[0].planes, planes)
  assert.equal(near[0].partMask, HERO_ALL_PARTS)
  assert.deepEqual(near[0].paintTint, [1, 0, 0, 1])
  assert.equal(near[0].worldMat[12], 100)
  planes.push([1, 0, 0, -3])
  assert.deepEqual(at([100, 10, 400]).map((i) => i.skin.id), ['dash', 'engine'], 'a cleave opens the bay and the cabin')
  assert.deepEqual(at([100, 10, 400])[0].planes, [[1, 0, 0, -3]], 'cleave planes follow the parent')
  planes.length = 0
  piece.hero.partMask = (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.HOOD)) >>> 0
  const open = at([100, 10, 400])
  assert.deepEqual(open.map((i) => i.skin.id), ['engine'], 'a detached hood opens the bay')
  assert.equal(open[0].worldMat[12], 100 + 5 * 0.25, 'parentWorld · transform')
  piece.hero.ejected = true
  assert.deepEqual(at([100, 10, 101]), [], 'a blasted-off chunk with no cleave plane carries no sub-meshes')
  planes.push([1, 0, 0, -3])
  piece.hero.partMask = HERO_ALL_PARTS
  assert.deepEqual(at([100, 10, 101]).map((i) => i.skin.id), ['dash', 'engine'], 'a cleaved half keeps its clipped sub-meshes')
  piece.hero.partMask = 1 << HERO_PART_ID.DOOR_FL
  assert.deepEqual(at([100, 10, 101]), [], 'a flying door never draws the cockpit')
  releaseWornHero(piece.hero)
  assert.deepEqual(released, ['body', 'dash', 'engine'])
})

test('selectHeroSkin draws the coarse far exterior only for an intact car seen from outside at HERO_LOD1_DIST', () => {
  assert.equal(HERO_LOD1_DIST, 260)
  const skin = (id) => ({ id, release() {} })
  const full = skin('full'), far = skin('far')
  const hero = (more = {}) => ({ skin: full, lod1: far, planes: [], partMask: HERO_ALL_PARTS, ...more })
  const pick = (h, opts) => selectHeroSkin(h, opts).id
  assert.equal(pick(hero(), {}), 'full', 'no distance: full')
  assert.equal(pick(hero(), { cameraDistCells: 259.9 }), 'full', 'close: full')
  assert.equal(pick(hero(), { cameraDistCells: 260 }), 'far', 'far and intact: coarse')
  assert.equal(pick(hero({ partMask: undefined }), { cameraDistCells: 400 }), 'far', 'an unset mask is intact')
  assert.equal(pick(hero({ partMask: -1 }), { cameraDistCells: 400 }), 'far', 'a signed all-parts mask is intact')
  assert.equal(pick(hero(), { cameraDistCells: 400, insideCabin: true }), 'full', 'inside the cabin: full')
  assert.equal(pick(hero({ planes: [[1, 0, 0, -3]] }), { cameraDistCells: 400 }), 'full', 'sliced: full')
  assert.equal(pick(hero({ hulk: true }), { cameraDistCells: 400 }), 'full', 'a wreck hulk: full')
  assert.equal(pick(hero({ ejected: true }), { cameraDistCells: 400 }), 'full', 'an ejected chunk: full')
  assert.equal(pick(hero({ partMask: (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.DOOR_FL)) >>> 0 }), { cameraDistCells: 400 }), 'full', 'a detached panel: full')
  assert.equal(pick(hero(), { cameraDistCells: 10, forceLod: 1 }), 'far', 'forceLod 1 draws the coarse skin up close')
  assert.equal(pick(hero({ hulk: true }), { forceLod: 1 }), 'far', 'forceLod 1 overrides damage too')
  assert.equal(pick(hero(), { cameraDistCells: 400, forceLod: 0 }), 'full', 'forceLod 0 keeps the full skin')
  assert.equal(pick(hero({ lod1: undefined }), { cameraDistCells: 400, forceLod: 1 }), 'full', 'no coarse skin: full')

  // The LOD distance runs to the centre of the piece's box, whose `pos` is the min corner, at any heading.
  const boxed = (rot) => ({ cell: 0.25, rot, pos: [100, 10, 100], born: { com: [0, 0, 0], size: [10, 10, 10] } })
  assert.ok(heroEyeDist(boxed([0, 0, 0, 1]), [101.25, 11.25, 101.25]) < 1e-9)
  assert.ok(heroEyeDist(boxed([0, Math.SQRT1_2, 0, Math.SQRT1_2]), [101.25, 11.25, 98.75]) < 1e-9, 'a quarter turn about y swings +x to -z')
  assert.ok(Math.abs(heroEyeDist({ ...boxed([0, 0, 0, 1]), born: { com: [5, 5, 5], size: [10, 10, 10] } }, [100, 10, 400]) - 300) < 1e-9, 'a centred com')

  // heroInstance picks the same skin; without options it keeps the full one. Sub-meshes go with the coarse skin.
  const piece = {
    cell: 0.25, rot: [0, 0, 0, 1], pos: [100, 10, 100], born: { com: [0, 0, 0], size: [10, 10, 10] }, deform: { impactCount: 0 },
    hero: { ...hero(), subs: [{ sub: { slot: 'cockpit', id: 'dash' }, skin: skin('dash') }], original: {}, front: 0 },
  }
  assert.equal(heroInstance(piece, [0, 0, 0]).skin.id, 'full', 'no options: full')
  assert.equal(heroInstance(piece, [0, 0, 0], { cameraDistCells: 300 }).skin.id, 'far')
  assert.equal(heroInstance(piece, [0, 0, 0], { cameraDistCells: 100 }).skin.id, 'full')
  // The coarse skin has no cabin behind its panes, so it draws them as opaque smoked glass (no see-through pop).
  assert.equal(heroInstance(piece, [0, 0, 0], { cameraDistCells: 275 }).opaqueGlass, true, 'coarse skin: opaque glass')
  assert.ok(!heroInstance(piece, [0, 0, 0], { cameraDistCells: 245 }).opaqueGlass, 'full skin with cockpit sub: real glass')
  assert.ok(!heroInstance(piece, [0, 0, 0]).opaqueGlass, 'no options with cockpit sub: real glass')
  assert.equal(heroInstance(piece, [0, 0, 0], { cameraDistCells: 10, forceLod: 1 }).opaqueGlass, true, 'forced coarse skin: opaque glass')
  // #1137: a closed intact hero with NO cockpit sub-mesh draws opaque smoked glass instead of a see-through void onto the road,
  // while keeping `coarse: false` so two-tone livery still uses exact per-part masks; open/damaged states stay see-through.
  const noCabin = { ...piece, hero: { ...piece.hero, subs: undefined, livery: { variant: 'patrol', equipmentParts: 0 }, liveryOn: true } }
  const noCabinNear = heroInstance(noCabin, [0, 0, 0], { cameraDistCells: 100 })
  assert.equal(noCabinNear.opaqueGlass, true, 'closed empty-cabin hero: opaque glass')
  assert.equal(noCabinNear.coarse, false, 'full skin empty-cabin hero keeps coarse=false so livery uses per-part masks')
  const noCabinFar = heroInstance(noCabin, [0, 0, 0], { cameraDistCells: 275 })
  assert.equal(noCabinFar.opaqueGlass, true, 'coarse skin empty-cabin hero: opaque glass')
  assert.equal(noCabinFar.coarse, true, 'coarse skin sets coarse=true for livery door box fallback')
  assert.equal(heroInstance(noCabin, [0, 0, 0], { cameraDistCells: 100, insideCabin: true }).opaqueGlass, false, 'inside empty-cabin hero: see-through glass')
  assert.equal(heroInstance({ ...noCabin, hero: { ...noCabin.hero, hulk: true } }, [0, 0, 0], { cameraDistCells: 100 }).opaqueGlass, false, 'wrecked empty-cabin hero: see-through glass')
  assert.equal(heroInstance({ ...noCabin, charred: 0.4 }, [0, 0, 0], { cameraDistCells: 100 }).opaqueGlass, false, 'charred empty-cabin hero: see-through glass')
  assert.equal(heroInstance({ ...noCabin, hero: { ...noCabin.hero, ejected: true } }, [0, 0, 0], { cameraDistCells: 100 }).opaqueGlass, false, 'ejected empty-cabin hero: see-through glass')
  assert.equal(heroInstance({ ...noCabin, hero: { ...noCabin.hero, planes: [[1, 0, 0, -5]] } }, [0, 0, 0], { cameraDistCells: 100 }).opaqueGlass, false, 'cleaved empty-cabin hero: see-through glass')
  assert.equal(heroInstance({ ...noCabin, hero: { ...noCabin.hero, partMask: (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.DOOR_FL)) >>> 0 } }, [0, 0, 0], { cameraDistCells: 100 }).opaqueGlass, false, 'door-off empty-cabin hero: see-through glass')
  // A burned hulk or a charred car is a wreck: its patrol strobes go dark with its running lamps.
  assert.equal(heroInstance(piece, [0, 0, 0]).wrecked, false, 'an intact car is no wreck')
  assert.equal(heroInstance({ ...piece, hero: { ...piece.hero, hulk: true } }, [0, 0, 0]).wrecked, true, 'a hulk is a wreck')
  assert.equal(heroInstance({ ...piece, charred: 0.4 }, [0, 0, 0]).wrecked, true, 'a charred car is a wreck')
  // A parked car has its running DRLs and running tail lamps off; a non-parked car keeps them on.
  assert.deepEqual(heroInstance({ ...piece, parked: true, lamps: [0, 0, 0, 1] }, [0, 0, 0]).lampMask, [0, 0, 0, 0], 'parked car has all lamps off')
  assert.ok(heroInstance({ ...piece, parked: false, lamps: [0, 0, 0, 1] }, [0, 0, 0]).lampMask.every((v) => v > 0), 'active car keeps running lamps on')
  assert.equal(heroInstance({ ...piece, strobes: false }, [0, 0, 0]).strobes, false, 'strobes off passes through to hero instance')
  assert.equal(heroInstance({ ...piece, strobes: true }, [0, 0, 0]).strobes, true, 'strobes on passes through to hero instance')
  const subs = (lod) => heroSubMeshInstances(piece, [0, 0, 0], lod).map((i) => i.skin.id)
  assert.deepEqual(subs({ cameraDistCells: 100 }), ['dash'])
  assert.deepEqual(subs({ cameraDistCells: 300 }), [], 'the coarse skin carries no sub-meshes')
  assert.deepEqual(subs({ eye: [100, 10, 400] }), [], 'from the eye distance as well')
  assert.deepEqual(subs({ cameraDistCells: 300, insideCabin: true }), ['dash'], 'inside, the full skin and its cabin stay')
  assert.deepEqual(subs({ cameraDistCells: 10, forceLod: 1 }), [], 'forceLod 1 drops them up close')
  assert.deepEqual(subs({ cameraDistCells: 300, forceLod: 0 }), ['dash'], 'forceLod 0 keeps them')
  const released = []
  releaseWornHero({ skin: { release: () => released.push('full') }, lod1: { release: () => released.push('far') }, subs: [{ skin: { release: () => released.push('dash') } }] })
  assert.deepEqual(released, ['full', 'far', 'dash'], 'releasing a worn hero releases its coarse skin with the rest')
})

test('writeBakedCar publishes heroLod1 beside heroMesh, drops a stale one and vehicleHero resolves it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-lod1-'))
  try {
    const tri = (part) => ({ vertices: Float32Array.of(0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1),
      ranges: Uint32Array.of(0, 3, 0, 0), tags: Uint8Array.of(0, 0, 0, part, 0, 0, 0, part, 0, 0, 0, part), indices: Uint16Array.of(0, 1, 2), atlas: new Uint8Array(128 * 128 * 4) })
    const heroBytes = packHeroMesh(tri(HERO_PART_ID.HOOD)), heroLod1Bytes = packHeroMesh(tri(HERO_PART_ID.BODY))
    const charts = [[4, 1, 0.1, 0.1, 0.2, 0.2]]
    assert.throws(() => writeBakedCar(dir, 'car', { name: 'Fixture', variants: [] }, { heroBytes, heroLod1Bytes }), /heroLod1Charts/)
    writeBakedCar(dir, 'car', { name: 'Fixture', variants: [], heroLod1Charts: charts }, { heroBytes, heroLod1Bytes })
    const record = JSON.parse(readFileSync(join(dir, 'car.json')))
    const sha = createHash('sha256').update(heroLod1Bytes).digest('hex')
    assert.deepEqual(record.heroLod1, { version: 1, url: `${sha}.hms`, sha256: sha, byteLength: heroLod1Bytes.length })
    assert.notEqual(record.heroLod1.sha256, record.heroMesh.sha256)
    validateHeroMesh(readFileSync(join(dir, record.heroLod1.url)))
    writeBakedCar(dir, 'car', record)
    assert.throws(() => writeBakedCar(dir, 'car', { ...record, heroLod1: { ...record.heroLod1, byteLength: 3 } }), /does not match/)
    assert.throws(() => writeBakedCar(dir, 'car', { ...record, heroLod1Charts: undefined }), /heroLod1Charts/)
    // A new LOD0 without a coarse skin drops the old one: a far skin never outlives the mesh it was baked with.
    writeBakedCar(dir, 'car2', record, { heroBytes })
    const fresh = JSON.parse(readFileSync(join(dir, 'car2.json')))
    assert.equal(fresh.heroLod1, undefined)
    assert.equal(fresh.heroLod1Charts, undefined)

    globalThis.location ??= { href: 'http://localhost/' }
    const hero = vehicleHero(record, 'http://localhost/cars/car.json')
    assert.equal(hero.lod1.url, `http://localhost/cars/${sha}.hms`)
    assert.deepEqual(hero.lod1Charts, charts)
    assert.equal(vehicleHero({ heroMesh: record.heroMesh }, 'http://localhost/cars/car.json').lod1, undefined)
    for (const bad of [{ heroLod1: { ...record.heroLod1, url: 'x.hms' } }, { heroLod1: record.heroLod1, heroLod1Charts: undefined },
      { heroLod1: record.heroLod1, heroLod1Charts: [[1, 2]] }, { heroLod1: null }]) {
      assert.throws(() => vehicleHero({ ...record, heroLod1Charts: charts, ...bad }, 'car.json'), /Invalid heroLod1/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bakeHeroRimCenter packs a wheel rim centre that replaces only the procedural spokes', () => {
  // A 64-segment disc 0.2 thick along x (the thinnest axis becomes the axle).
  const positions = [], indices = [], uvs = []
  const seg = 64
  for (const x of [0, 0.2]) {
    positions.push(x, 0, 0); uvs.push(0.25, 0.25)
    for (let i = 0; i < seg; i++) { positions.push(x, 2 * Math.cos(i / seg * 2 * Math.PI), 2 * Math.sin(i / seg * 2 * Math.PI)); uvs.push(0.25, 0.25) }
  }
  for (let i = 0; i < seg; i++) {
    const j = (i + 1) % seg
    indices.push(0, 1 + j, 1 + i)
    indices.push(seg + 1, seg + 2 + i, seg + 2 + j)
    indices.push(1 + i, 1 + j, seg + 2 + j, 1 + i, seg + 2 + j, seg + 2 + i)
  }
  const solid = (r, g, b) => writePng(4, 4, Uint8Array.from({ length: 64 }, (_, i) => [r, g, b, 255][i % 4]))
  const bytes = glb({ positions, indices, uvs, base: solid(200, 200, 210), mr: solid(0, 60, 255) })
  const rim = bakeHeroRimCenter(bytes, { targetTris: 120 })
  assert.equal(rim.stats.axle, 'x')
  assert.ok(rim.count % 3 === 0 && rim.count / 3 <= 120 && rim.count > 0, JSON.stringify(rim.stats))
  const data = decodeRimMesh(rim)
  for (let v = 0; v < rim.count; v++) {
    const o = v * 15
    assert.ok(Math.hypot(data[o], data[o + 1]) <= 0.72 + 1e-4, 'radial extent within rimRadius')
    assert.ok(data[o + 2] >= -0.18 - 1e-4 && data[o + 2] <= 0.44 + 1e-4, 'axial depth within the face span')
    assert.equal(data[o + 9], 1, 'spins with the wheel')
    assert.ok(Math.abs(data[o + 11] - 1) < 0.01 && data[o + 12] < 0.4, 'metal-rough sampled')
    assert.equal(data[o + 13], 3, 'machined finish')
    assert.equal(data[o + 14], 0)
  }
  const stock = buildWheelMesh({})
  const withRim = buildWheelMesh({ rimMesh: { count: rim.count, dataB64: rim.dataB64 } })
  const base = withRim.length - rim.count * 15
  assert.ok(base < stock.length, 'procedural spokes are gone')
  assert.deepEqual(withRim.subarray(base), data, 'the rim centre is appended verbatim')
  assert.deepEqual(withRim.subarray(0, 100), stock.subarray(0, 100), 'tyre and barrel unchanged')
  assert.throws(() => decodeRimMesh({ count: 3, dataB64: rim.dataB64 }), /Invalid wheel rimMesh/)
})

test("every hero's drawn tyres are rough near-black rubber that gives back less light than its rims (#584)", () => {
  // The patrol's gloss-black and the steiner's graphite spokes were tinted metal whose near-black albedo was also its
  // reflectance: they reflected nothing and drew as holes darker than tyres whose rubber (rough 0.62) wore a grey
  // sheen. A rim gives back its diffuse share plus a reflected image (the shader's f0, never below 4%); a tyre's sheen
  // is spread thin by its roughness, so it gives back its diffuse colour.
  const give = (c, metal) => c * (1 - metal) + Math.max(0.04, 0.04 + (c - 0.04) * metal)
  for (const hero of Object.values(HERO_VEHICLES)) {
    const look = wheelLook(hero.wheels), mesh = buildWheelMesh(look)
    const alloy = look.rim.map((c) => c ** 2.2)
    let tyre = 0, tyres = 0, rim = 0, rims = 0, roughest = 1
    for (let o = 0; o < mesh.length; o += 15) {
      const [r, g, b] = mesh.subarray(o + 6, o + 9), metal = mesh[o + 11], kind = mesh[o + 13]
      if (kind === 1 || kind === 2) { tyre += 0.2126 * r + 0.7152 * g + 0.0722 * b; tyres++; roughest = Math.min(roughest, mesh[o + 12]) }
      else if (r === Math.fround(alloy[0]) && g === Math.fround(alloy[1]) && b === Math.fround(alloy[2])) {
        rim += 0.2126 * give(r, metal) + 0.7152 * give(g, metal) + 0.0722 * give(b, metal); rims++
      }
    }
    assert.ok(tyres > 0 && rims > 0, `${hero.id}: found tyre and spokes`)
    assert.ok(roughest >= 0.85, `${hero.id}: tyre roughness ${roughest}`)
    assert.ok(rim / rims > 1.2 * tyre / tyres, `${hero.id}: rims give back ${(rim / rims).toFixed(4)}, tyres ${(tyre / tyres).toFixed(4)}`)
  }
})

/** The vertex UVs and the 128x128 RGBA atlas of an HMS1 payload. */
function readHmsAtlas(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const vertices = view.getUint32(8, true), indexCount = view.getUint32(12, true), ranges = view.getUint32(16, true)
  const first = 32 + ranges * 16
  const atlasAt = Math.ceil((first + vertices * 20 + indexCount * 2) / 4) * 4
  const uv = Array.from({ length: vertices }, (_, i) => [12, 14].map((k) => view.getUint16(first + i * 20 + k, true) / 65535))
  const side = view.getUint32(20, true)
  const texel = ([u, v]) => {
    const at = atlasAt + (Math.floor(v * side) * side + Math.floor(u * side)) * 4
    return [0, 1, 2, 3].map((k) => bytes[at + k])
  }
  return { uv, texel, side, atlasAt }
}

test('bakeHeroSubMesh bakes a textured GLB into a true-colour albedo + roughness block atlas', () => {
  // A box whose x < 0 half maps to the red half of a 64x64 base texture and x > 0 to the blue half.
  const box = closedBox(8, 2)
  const uvs = []
  for (let i = 0; i < box.positions.length; i += 3) uvs.push(box.positions[i] < 0 ? 0.25 : 0.75, 0.5)
  const base = writePng(64, 64, Uint8Array.from({ length: 64 * 64 * 4 }, (_, i) => {
    const x = (i >> 2) % 64
    return (x < 32 ? [220, 30, 30, 255] : [30, 30, 220, 255])[i % 4]
  }))
  const mr = writePng(64, 64, Uint8Array.from({ length: 64 * 64 * 4 }, (_, i) => [0, 60, 0, 255][i % 4]))
  const bytes = glb({ positions: box.positions, indices: box.indices, uvs, base, mr })
  const sub = bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'seat-fl', box: SEAT_BOX, targetTris: 300 })
  validateHeroMesh(sub.bytes)
  assert.equal(sub.stats.flags, HERO_FLAG_ALBEDO_ATLAS | HERO_FLAG_DOUBLE_SIDED, 'a base texture turns the atlas on by default')
  assert.ok(sub.stats.atlas.blocks > 0 && sub.stats.atlas.blocks <= 4096 && sub.stats.atlas.pairs > 0, JSON.stringify(sub.stats.atlas))
  const h = readHms(sub.bytes), { uv, texel } = readHmsAtlas(sub.bytes)
  assert.ok(h.verts.every(({ tags }) => tags[1] === 5))
  // The box fits SEAT_BOX: source x maps to fine x around the box's centre, 110.
  let red = 0, blue = 0
  for (let i = 0; i < h.verts.length; i++) {
    const [r, g, b, a] = texel(uv[i])
    assert.equal(a, 60, 'roughness rides in alpha from the metal-rough green channel')
    assert.ok(g < 60)
    if (h.verts[i].p[0] < 106) { assert.ok(r > 180 && b < 80, `red side ${[r, g, b]}`); red++ }
    if (h.verts[i].p[0] > 114) { assert.ok(b > 180 && r < 80, `blue side ${[r, g, b]}`); blue++ }
  }
  assert.ok(red > 8 && blue > 8, `${red} red / ${blue} blue vertices checked`)
  // Without a base texture the default stays the legacy double-sided detail atlas; asking for albedo then fails.
  const plain = glb({ positions: box.positions, indices: box.indices })
  assert.equal(bakeHeroSubMesh(plain, { slot: 'cockpit', id: 'x', box: SEAT_BOX, targetTris: 300 }).stats.flags, HERO_FLAG_DOUBLE_SIDED)
  assert.throws(() => bakeHeroSubMesh(plain, { slot: 'cockpit', id: 'x', box: SEAT_BOX, flags: 5 }), /no base colour texture/)
})

test('anchor placement turns about y, tilts about z toward +x, scales per axis and warps in car cells', () => {
  // A 0.2 x 2 x 0.2 post standing on the origin.
  const box = closedBox(2, 2)
  const positions = box.positions.map((x, i) => (i % 3 === 1 ? x + 1 : x * 0.1))
  const bytes = glb({ positions, indices: box.indices })
  const place = (extra) => readHms(bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'post', anchor: { from: [0, 0, 0], to: [100, 20, 45] }, scale: 10, targetTris: 100, ...extra }).bytes)
  const span = (h, k) => [Math.min(...h.verts.map((v) => v.p[k])), Math.max(...h.verts.map((v) => v.p[k]))]
  const upright = place({})
  assert.deepEqual(span(upright, 1), [20, 40], 'anchor lands at the target, scale 10 cells per unit')
  const tilted = place({ rotateZ: 30 })
  const top = tilted.verts.filter((v) => v.p[1] > 36), bottom = tilted.verts.filter((v) => v.p[1] < 22)
  const meanX = (vs) => vs.reduce((s, v) => s + v.p[0], 0) / vs.length
  assert.ok(top.length && bottom.length && meanX(top) - meanX(bottom) > 8, `positive tilt tips +y toward +x (${meanX(top)} vs ${meanX(bottom)})`)
  const squat = place({ scale: [10, 5, 10] })
  assert.deepEqual(span(squat, 1), [20, 30], 'per-axis scale')
  const warped = place({ warp: [{ axis: 'y', points: [[30, 30], [40, 34]] }] })
  assert.deepEqual(span(warped, 1), [20, 34], 'a warp compresses past its first breakpoint and leaves the rest')
  assert.throws(() => place({ warp: [{ axis: 'w', points: [[0, 0], [1, 1]] }] }), /warp/)
})

test('module bakes from a path are cached by GLB digest and options', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hero-modules-cache-'))
  try {
    const path = join(dir, 'seat.glb')
    writeFileSync(path, glb(closedBox(12, 2)))
    const opts = { slot: 'cockpit', id: 'seat-fl', box: SEAT_BOX, targetTris: 400, cacheDir: join(dir, 'cache') }
    const cold = bakeHeroSubMesh(path, opts)
    const warm = bakeHeroSubMesh(path, opts)
    assert.equal(cold.stats.cache, 'miss')
    assert.equal(warm.stats.cache, 'hit')
    assert.deepEqual(warm.bytes, cold.bytes)
    assert.equal(bakeHeroSubMesh(path, { ...opts, targetTris: 300 }).stats.cache, 'miss', 'options are part of the key')
    assert.equal(bakeHeroSubMesh(path, { ...opts, cacheDir: null }).stats.cache, undefined, 'cacheDir: null bakes fresh')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('modular packs fall back to procedural geometry when their GLBs are absent', () => {
  const empty = mkdtempSync(join(tmpdir(), 'hero-modules-none-'))
  try {
    assert.equal(richterK3Modules(empty), null)
    assert.equal(resolveHeroModules('suv', empty), null)
    assert.equal(resolveHeroModules('suv', null), null, 'null forces the procedural cockpit')
    assert.equal(resolveHeroModules('saloon'), null, 'cars without a pack stay procedural')
    assert.equal(heroModulesHaveCockpit(null), false)
    assert.equal(heroModulesHaveCockpit({ subs: [{ file: 'e.glb', opts: { slot: 'engineBay' } }] }), false)
    assert.equal(heroModulesHaveCockpit({ subs: [{ file: 'd.glb', opts: { slot: 'cockpit' } }] }), true)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test('hasHeroEngineBay sees a bay in the exterior or in any sub-mesh', () => {
  const sub = (slot, hasEngineBay = false) => ({ sub: { slot }, skin: { hasEngineBay } })
  assert.equal(hasHeroEngineBay(undefined), false)
  assert.equal(hasHeroEngineBay({ skin: { hasEngineBay: false }, subs: [] }), false)
  assert.equal(hasHeroEngineBay({ skin: { hasEngineBay: true }, subs: [] }), true)
  assert.equal(hasHeroEngineBay({ skin: { hasEngineBay: false }, subs: [sub('cockpit')] }), false)
  assert.equal(hasHeroEngineBay({ skin: { hasEngineBay: false }, subs: [sub('cockpit'), sub('engineBay')] }), true)
  assert.equal(hasHeroEngineBay({ skin: { hasEngineBay: false }, subs: [sub('cockpit', true)] }), true)
})

test('cockpitScreenClearance tells flush, buried and floating screens apart', () => {
  // A wall at fine x = 100 facing an eye at x = 60; screen quads are in body cells (fine / 4).
  const wall = Float32Array.from([100, 0, 0, 100, 80, 0, 100, 0, 80, 100, 80, 0, 100, 80, 80, 100, 0, 80])
  const eye = [60, 40, 40]
  const quad = (x) => ({ center: [x / 4, 10, 10], halfW: 2, halfH: 2, leanDeg: 0 })
  const flush = cockpitScreenClearance(wall, eye, { screen: quad(99.7) }).screen
  assert.deepEqual(flush, { rays: 117, clear: 117, buried: 0, occluded: 0, backed: 117 })
  const buried = cockpitScreenClearance(wall, eye, { screen: quad(101) }).screen
  assert.equal(buried.buried, 117)
  const floating = cockpitScreenClearance(wall, eye, { screen: quad(96) }).screen
  assert.deepEqual([floating.clear, floating.backed], [117, 0])
  assert.equal(cockpitScreenClearance(wall, eye, { hub: { ...quad(99.7), halfW: 0.2, halfH: 0.2 } }).hub.rays, 1)
  // The decoder reads back what the baker packed.
  const sub = bakeHeroSubMesh(glb(closedBox(4, 2)), { slot: 'cockpit', id: 'x', box: SEAT_BOX, targetTris: 200 })
  const tris = heroMeshTriangles(sub.bytes)
  assert.equal(tris.length / 9, readHms(sub.bytes).tris.length)
  assert.ok(tris.every(Number.isFinite))
})

test('the albedo atlas is a whole-mesh mode, never read from one vertex: the exterior reuses bit 1 for creases', () => {
  const box = closedBox(8, 2)
  const uvs = []
  for (let i = 0; i < box.positions.length; i += 3) uvs.push(0.5, 0.5)
  const base = writePng(4, 4, Uint8Array.from({ length: 64 }, (_, i) => [200, 40, 40, 255][i % 4]))
  const textured = bakeHeroSubMesh(glb({ ...box, uvs, base }), { slot: 'cockpit', id: 'a', box: SEAT_BOX, targetTris: 200 })
  const copy = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  assert.equal(decodeMesh(copy(textured.bytes)).hasAlbedoAtlas, true)
  // Clear the bit on one vertex, as an exterior with a few crease vertices would look: no longer an albedo mesh.
  const mixed = Uint8Array.from(textured.bytes)
  const view = new DataView(mixed.buffer), first = 32 + view.getUint32(16, true) * 16
  mixed[first + 17] &= ~HERO_FLAG_ALBEDO_ATLAS
  assert.equal(decodeMesh(copy(mixed)).hasAlbedoAtlas, false)
  assert.equal(decodeMesh(copy(bakeHeroSubMesh(glb(box), { slot: 'cockpit', id: 'b', box: SEAT_BOX, targetTris: 200 }).bytes)).hasAlbedoAtlas, false)
  assert.ok(!/tags\.y & 1u|tags\.y & \(?1\)?u\)/.test(HERO_SHADER), 'the shader never tests vertex flag bit 1')
  assert.ok(HERO_SHADER.includes('obj.sizeMode.w & 64u'), 'the shader reads the per-instance albedo bit')
})

test('QEM runs in a 100-unit frame: a watertight steering-wheel-sized mesh with sub-millimetre bevels reduces by QEM', () => {
  // A 2-unit box placed at 7 cells per unit (14 cells, a steering wheel's size) with one corner of each face split
  // 7e-5 units (5e-4 cells) from the corner: Rust's 0.001-unit weld merged those corners in fine cells, called the
  // sound mesh open and sent it to blotchy cluster decimation.
  const box = closedBox(12, 2)
  const positions = [...box.positions], indices = []
  for (let f = 0; f < box.indices.length; f += 3) {
    const [a, b, c] = box.indices.slice(f, f + 3)
    if (f % 48 !== 0) { indices.push(a, b, c); continue }
    const at = (i) => positions.slice(i * 3, i * 3 + 3)
    const [pa, pb, pc] = [a, b, c].map(at)
    const p = pa.map((x, k) => x + 7e-5 * ((pb[k] - x) + (pc[k] - x)) / Math.hypot(...pb.map((y, j) => y - pa[j] + pc[j] - pa[j])))
    const id = positions.length / 3
    positions.push(...p)
    indices.push(a, b, id, b, c, id, c, a, id)
  }
  const wheel = bakeHeroSubMesh(glb({ positions, indices }), {
    slot: 'cockpit', id: 'steering-wheel', anchor: { from: [0, 0, 0], to: [150, 40, 30] }, scale: 7, targetTris: 600,
  })
  assert.equal(wheel.stats.method, 'qem', JSON.stringify(wheel.stats))
  assert.equal(wheel.stats.fallback, undefined)
  assert.ok(wheel.stats.triangles <= 600 && wheel.stats.triangles > 200, JSON.stringify(wheel.stats))
  const { verts } = readHms(wheel.bytes)
  for (let k = 0; k < 3; k++) {
    const values = verts.map((v) => v.p[k]), centre = [150, 40, 30][k]
    assert.ok(Math.abs(Math.min(...values) - (centre - 7)) < 0.05 && Math.abs(Math.max(...values) - (centre + 7)) < 0.05, `unscaled back to 14 cells on axis ${k}`)
  }
  // The rim's unit-wheel space (radius 0.72) gets the same frame.
  const rim = bakeHeroRimCenter(glb({ positions: positions.map((x, i) => i % 3 === 2 ? x * 0.2 : x), indices }), { targetTris: 600 })
  assert.equal(rim.stats.method, 'qem', JSON.stringify(rim.stats))
})

test('a large albedo sub-mesh packs a 256 x 256 HMS1 atlas; small ones and exteriors keep 128 x 128', () => {
  const box = closedBox(40, 2)
  const uvs = []
  for (let i = 0; i < box.positions.length; i += 3) uvs.push(box.positions[i] < 0 ? 0.25 : 0.75, 0.5)
  const base = writePng(64, 64, Uint8Array.from({ length: 64 * 64 * 4 }, (_, i) => ((i >> 2) % 64 < 32 ? [220, 30, 30, 255] : [30, 30, 220, 255])[i % 4]))
  const bytes = glb({ positions: box.positions, indices: box.indices, uvs, base })
  const big = bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'cockpit-dash', box: SEAT_BOX, targetTris: 12_000, cacheDir: null })
  assert.equal(big.stats.method, 'qem')
  assert.equal(big.stats.atlas.side, 256, JSON.stringify(big.stats))
  assert.ok(big.stats.atlas.blocks > 4096 && big.stats.triangles > 11_000, 'no 0.88x retreat to fit 4,096 blocks')
  validateHeroMesh(big.bytes)
  const view = new DataView(big.bytes.buffer, big.bytes.byteOffset, big.bytes.byteLength)
  assert.deepEqual([view.getUint32(20, true), view.getUint32(24, true)], [256, 256])
  const copy = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
  const decoded = decodeMesh(copy(big.bytes))
  assert.equal(decoded.atlasSide, 256)
  assert.equal(decoded.atlas.length, 256 * 256 * 4)
  assert.equal(decoded.hasAlbedoAtlas, true)
  const { uv, texel, side } = readHmsAtlas(big.bytes)
  assert.equal(side, 256)
  const h = readHms(big.bytes)
  const reds = h.verts.filter((v, i) => v.p[0] < 106 && texel(uv[i])[0] > 180).length
  assert.ok(reds > 100, `${reds} red vertices read back from the 256 atlas`)
  // A small textured bake and the untextured detail look-up stay at 128.
  const small = bakeHeroSubMesh(bytes, { slot: 'cockpit', id: 'seat-fl', box: SEAT_BOX, targetTris: 1000, cacheDir: null })
  assert.equal(small.stats.atlas.side, 128)
  assert.equal(new DataView(small.bytes.buffer, small.bytes.byteOffset).getUint32(20, true), 128)
  assert.equal(decodeMesh(copy(small.bytes)).atlasSide, 128)
  const plain = bakeHeroSubMesh(glb(box), { slot: 'cockpit', id: 'x', box: SEAT_BOX, targetTris: 12_000, cacheDir: null })
  assert.equal(new DataView(plain.bytes.buffer, plain.bytes.byteOffset).getUint32(20, true), 128)
  // The packer takes exactly the allowed sides; a decoder rejects a non-square header.
  const one = { vertices: Float32Array.of(0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 1, 1),
    tags: new Uint8Array(12), ranges: Uint32Array.of(0, 3, 0, 0), indices: Uint16Array.of(0, 1, 2) }
  for (const n of [128, 256]) validateHeroMesh(packHeroMesh({ ...one, atlas: new Uint8Array(n * n * 4) }))
  assert.throws(() => packHeroMesh({ ...one, atlas: new Uint8Array(64 * 64 * 4) }), /inconsistent/)
  const skewed = Uint8Array.from(big.bytes)
  new DataView(skewed.buffer).setUint32(24, 128, true)
  assert.throws(() => decodeMesh(copy(skewed)), /Invalid HMS1/)
  assert.throws(() => validateHeroMesh(skewed), /invalid HMS1/)
})

test('a modular cockpit hides the firewall faces across both footwells at knee height; door and floor lining stay', () => {
  const [w, h, d] = [188, 70, 90]
  const kinds = new Uint16Array(w * h * d), exteriorAir = new Uint8Array(w * h * d)
  const at = (x, y, z) => (y * d + z) * w + x
  const piece = (subs) => ({
    hero: {
      skin: { hasEngineBay: false }, subs, planes: [], front: 0,
      original: { size: [w, h, d], kinds, exteriorAir, cabinSill: 36, mechanical: () => false },
    },
  })
  const cockpit = piece([{ sub: { slot: 'cockpit', id: 'cockpit-dash' }, skin: {} }])
  const procedural = piece(undefined)
  const bayOnly = piece([{ sub: { slot: 'engineBay', id: 'engine-i6' }, skin: {} }])
  assert.equal(hasHeroCockpit(cockpit.hero), true)
  assert.equal(hasHeroCockpit(bayOnly.hero), false)
  assert.equal(hasHeroCockpit(undefined), false)
  // A firewall cell whose rear (-x) face looks into interior cabin air, below the sill, at each knee zone.
  const firewall = (z, y = 20) => {
    kinds[at(130, y, z)] = 3
    return [130, y, z]
  }
  const left = firewall(Math.round(0.22 * d)), right = firewall(Math.round(0.78 * d)), middle = firewall(Math.round(0.42 * d))
  const rear = (p, hero) => heroFaceCovered(hero, ...p, 0, 0, 3)
  assert.equal(rear(left, cockpit), true, 'left knee slab hidden behind the modular dash')
  assert.equal(rear(right, cockpit), true, 'right knee slab hidden behind the modular dash')
  assert.equal(rear(middle, cockpit), true)
  assert.equal(rear(left, procedural), false, 'the procedural dash keeps its own footwell firewall')
  assert.equal(rear(right, bayOnly), false)
  // Door (z) and floor (y) lining at the same cell, and the firewall below knee height, stay drawn.
  assert.equal(heroFaceCovered(cockpit, ...left, 2, 0, 3), false, 'door lining')
  assert.equal(heroFaceCovered(cockpit, ...left, 1, 1, 3), false, 'floor carpet')
  assert.equal(rear(firewall(Math.round(0.22 * d), 8), cockpit), false, 'below knee height')
  assert.equal(rear(firewall(Math.round(0.05 * d)), cockpit), false, 'outside the cabin width')
})

test('an anchored modular-cockpit display paints square pixels at its own aspect', () => {
  assert.deepEqual(anchoredPixels(0.0935 / 0.028, 480, 768, 1600), [1600, 480])
  assert.deepEqual(anchoredPixels(2.5, 480, 768, 1600), [1200, 480])
  assert.deepEqual(anchoredPixels(0.07 / 0.024, 220, 384, 800), [640, 220])
  assert.deepEqual(anchoredPixels(Number.NaN, 480, 768, 1600), [768, 480])
  const anchor = { center: [30, 9, 9], halfW: 0.0935 * 22 / 4, halfH: 0.028 * 22 / 4, leanDeg: 12.7 }
  const outside = { low: [0, 0, 0], size: [188, 70, 90], per: 4 }
  const spec = computeCarPlayScreenLocal('suv', { eye: [25, 11, 6.4], outside, anchor })
  const quadAspect = spec.widthM / spec.heightM, pixelAspect = spec.pixels[0] / spec.pixels[1]
  assert.ok(Math.abs(pixelAspect / quadAspect - 1) < 0.02, `pixels ${spec.pixels.join('x')} on a ${quadAspect.toFixed(2)}:1 quad`)
  assert.deepEqual(computeCarPlayScreenLocal('suv', { eye: [25.025, 10.994, 6.461], outside: { low: [0, -2, 0], size: [188, 71, 87], per: 4 } }).pixels, [1024, 480])
})

test('a long-hooded GT keeps its display behind its own windscreen foot; a car with room keeps the old place (#584)', () => {
  // The Adler as baked: a 2.5 cm outside look, the eye 0.98 m up, a raked windscreen across the cabin whose foot at the
  // middle stands 0.44 m before the eye (the Adler's 0.42 m). The old layout stood the display 0.65 m before the eye,
  // in the cowl, where its hero windscreen socket blocked 30 of 234 rays.
  const eye = [24.71, 9.8, 7.83]
  const look = (footX, footY = 34) => {
    const size = [186, 56, 86], cells = new Uint16Array(size[0] * size[1] * size[2])
    for (let x = footX - 16; x <= footX; x++) for (let z = 20; z < 66; z++) {
      const y = Math.round(footY + (footX - x) * 0.5)
      cells[x + size[0] * (z + size[2] * y)] = 11
    }
    return { low: [0, 0, 0], size, per: 4, cells }
  }
  const corners = (s) => [-1, 1].flatMap((u) => [-1, 1].map((v) => s.center.map((c, i) => c + s.hu[i] * u + s.hv[i] * v)))
  const gt = look(116), footX = 116.5 / 4 / 10
  const station = dashStation(eye, gt)
  assert.ok(Math.abs(station.foot[0] - footX) < 1e-9, `foot read at ${station.foot[0]} m`)
  assert.ok(Math.abs(station.x - (footX - DASH_SETBACK)) < 1e-9 && station.shift < -0.2, `dash face at ${station.x} m (shift ${station.shift})`)
  const screen = computeCarPlayScreenLocal('suv', { eye, outside: gt })
  for (const p of corners(screen)) assert.ok(p[0] / 10 < footX - 0.02, `display corner ${p.map((c) => c.toFixed(2))} stands behind the windscreen foot at ${footX} m`)
  // It stands on the dash top, its top under the driver's sight line over the windscreen's foot (the Richter layout's
  // 16 cm bezel stood over that line and covered the road: the Adler's first driver-seat frame), slimmer to fit, its
  // canvas at its own aspect.
  const sight = (x) => 0.98 + (x - 2.471) * ((34 / 40 - 0.98) / (footX - 2.471))
  for (const p of corners(screen)) assert.ok(p[1] / 10 < sight(p[0] / 10), `display corner ${p.map((c) => c.toFixed(2))} under the sight line (${sight(p[0] / 10).toFixed(3)} m there)`)
  assert.ok(screen.heightM < 0.136 && screen.widthM / screen.heightM <= 3.2 + 1e-9, `a ${screen.widthM.toFixed(3)} x ${screen.heightM.toFixed(3)} m screen`)
  assert.ok(Math.abs(screen.pixels[0] / screen.pixels[1] / (screen.widthM / screen.heightM) - 1) < 0.03, `pixels ${screen.pixels.join('x')}`)
  // A windscreen with room (the patrol's middle foot, 0.72 m before the eye): the place every hero baked clear with.
  const roomy = computeCarPlayScreenLocal('suv', { eye, outside: look(128) })
  assert.equal(dashStation(eye, look(128)).shift, 0)
  assert.ok(Math.abs(roomy.center[0] / 10 - (2.471 + DASH_REACH + 0.05 - 0.018 * Math.cos((14 * Math.PI) / 180))) < 1e-9)
  assert.deepEqual([roomy.widthM, roomy.heightM, ...roomy.pixels].map((v) => +v.toFixed(6)), [0.276, 0.136, 1024, 480])
  // Glass over the eye is no windscreen foot before the driver (the Polygon's tall cab reads one 0.3 m over its eye).
  assert.equal(dashStation(eye, look(110, 44)).shift, 0)
})

test('the driver sits behind the windscreen\'s foot, not at 54% of the car\'s length (#584)', () => {
  // A synthetic shell the Adler's size (4.7 m long, 4 cells to each 10 cm): a hood and body to 0.85 m, a
  // roof at 1.25 m from the tail to `glassBack`, then a raked windscreen from there down to its foot at (`footX`, `footY`).
  const w = 188, h = 56, d = 88, per = 4
  const shell = ({ footX = 116, footY = 34, glassBack = 80, roofEnd = 40 } = {}) => {
    const cells = new Uint16Array(w * h * d)
    const put = (x, y, z, k) => { cells[x + w * (z + d * y)] = k }
    for (let x = 0; x < w; x++) for (let z = 8; z < 80; z++) for (let y = 0; y < Math.min(34, h); y++) put(x, y, z, 2)
    for (let x = roofEnd; x < glassBack; x++) for (let z = 20; z < 68; z++) for (let y = 49; y <= 50; y++) put(x, y, z, 2)
    for (let x = glassBack; x <= footX; x++) {
      const y = Math.round(50 - (x - glassBack) * (50 - footY) / (footX - glassBack))
      for (let z = 20; z < 68; z++) put(x, y, z, 11)
    }
    return cells
  }
  const place = (opts) => computeCabinSeatsAndEye(shell(opts), [w, h, d], per)
  const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} against ${b}`)

  // The Adler's: 0.41 m from its foot at the 54% seat (wheel 0.17 m from the eye). It is put 0.80 m behind its foot.
  const gt = place()
  assert.ok(gt.windscreen.before > 0.40 && gt.windscreen.before < 0.43, `the 54% seat leaves ${gt.windscreen.before} m`)
  near(gt.windscreen.distance, EYE_FOOT_TARGET, 0.005, 'a GT\'s eye behind its foot')
  assert.equal(gt.windscreen.limitedBy, 'foot')
  const roomy = place({ footX: 136 })
  assert.equal(roomy.windscreen.moved, 0, 'a car with room keeps its seat')
  assert.deepEqual(roomy.eye, [24.98, gt.eye[1], gt.eye[2]], 'the 54% eye: 54% of 4.7 m less 4 cm, and the same height and side everywhere')
  assert.equal(roomy.seats[0][0], 25.38)
  near(gt.eye[0], 24.98 - (gt.windscreen.distance - gt.windscreen.before) * 10, 0.005, 'the eye moved back by the shortfall')
  assert.deepEqual([gt.eye[1], gt.eye[2]], [roomy.eye[1], roomy.eye[2]], 'only the depth moves')
  near(gt.seats[0][0] - gt.eye[0], 0.4, 0.006, 'the seat stands where it did before the eye')
  assert.deepEqual(gt.seats.map((s) => s.slice(1)), roomy.seats.map((s) => s.slice(1)), 'seat height and sides do not move')
  // A car 0.715 m from its foot (the patrol's 0.72) is inside the band: it does not move. Nor does one whose glass ends the search window.
  assert.equal(place({ footX: 128 }).windscreen.moved, 0, `a foot over ${EYE_FOOT_MIN} m stays`)
  assert.equal(place({ footX: 159 }).windscreen.before, null, 'glass at the end of the search window is no windscreen foot (the Pious\'s hood)')
  assert.equal(place({ footX: 159 }).windscreen.moved, 0)
  assert.equal(place({ footY: 44 }).windscreen.before, null, 'a foot over the eye is not read (the Polygon\'s glass roof)')
  // The roof's rear end holds the eye: with the roof's run behind the glass starting at x 86 the eye stands 15 cm in front of that, 0.61 m from the foot.
  const short = place({ roofEnd: 86, glassBack: 92 })
  assert.equal(short.windscreen.limitedBy, 'roof')
  near(short.eye[0], 86 / per + 1.5, 0.005, 'the eye 15 cm ahead of the roof\'s end')
  assert.ok(short.windscreen.distance >= EYE_FOOT_FLOOR, `${short.windscreen.distance} m from the foot`)

  // The bake's check: eye to foot is at least EYE_FOOT_FLOOR for every record. It fails the old 54% seat of the GT.
  const record = (eye, opts) => ({ eye, looks: [{ size: [w, h, d], per, low: [0, 0, 0], ...runsOf(shell(opts)) }] })
  assert.throws(() => assertEyeBehindWindscreen(record([24.98, gt.eye[1], gt.eye[2]]), 'gt'), /"gt" seats its driver 0\.41 m behind its windscreen's foot/)
  near(assertEyeBehindWindscreen(record(gt.eye), 'gt'), EYE_FOOT_TARGET, 0.005, 'the placed eye passes')
  assert.ok(assertEyeBehindWindscreen(record(roomy.eye, { footX: 136 }), 'roomy') >= EYE_FOOT_FLOOR)
  assert.equal(assertEyeBehindWindscreen(record(roomy.eye, { footX: 159 }), 'hood-glass'), null)
  // Whatever the foot, a placed eye is at least the floor from it (or no foot is read), and the old seat fails it where it was near.
  let oldFails = 0
  for (let footX = 90; footX <= 160; footX += 2) {
    const opts = { footX, glassBack: Math.min(80, footX - 8) }
    const placed = place(opts), old = computeCabinSeatsAndEye(shell(opts), [w, h, d], per).windscreen.before
    assert.ok(placed.windscreen.distance === null || placed.windscreen.distance >= EYE_FOOT_FLOOR, `foot ${footX}: ${placed.windscreen.distance}`)
    if (old !== null && old < EYE_FOOT_FLOOR) oldFails++
  }
  assert.ok(oldFails > 5, `the 54% seat leaves under ${EYE_FOOT_FLOOR} m for ${oldFails} of the feet tried`)
})

test('a hero surface mask that fails to load warns once and leaves the skin to its coarse layers (#584)', async () => {
  const payload = Buffer.from('not really a png, but its bytes are verified')
  const mask = { url: 'http://localhost/mask.png', byteLength: payload.length, side: 4,
    sha256: createHash('sha256').update(payload).digest('hex') }
  const decoded = new Uint8Array(4 * 4 * 4).fill(7)
  const ok = async () => ({ ok: true, status: 200, arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.length) })
  const decode = async (bytes, side) => {
    assert.equal(side, 4)
    assert.equal(bytes.byteLength, payload.length)
    return decoded
  }
  const warnings = []
  const warn = console.warn
  console.warn = (message) => warnings.push(String(message))
  try {
    assert.equal(await loadSurfaceMask(ok, mask, new AbortController().signal, decode), decoded, 'a verified mask decodes')
    assert.equal(warnings.length, 0)
    const cases = [
      { what: 'a 404', get: async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }), pattern: /fetch failed \(404\)/ },
      { what: 'a network error', get: async () => { throw new TypeError('network down') }, pattern: /network down/ },
      { what: 'a wrong digest', descriptor: { ...mask, sha256: '0'.repeat(64) }, pattern: /SHA-256 mismatch/ },
      { what: 'a decode failure', decoder: async () => { throw new Error('Hero surface mask size mismatch') }, pattern: /size mismatch/ },
    ]
    for (const { what, get = ok, decoder = decode, descriptor = mask, pattern } of cases) {
      warnings.length = 0
      assert.equal(await loadSurfaceMask(get, descriptor, new AbortController().signal, decoder), null, `${what} is not fatal`)
      assert.equal(warnings.length, 1, `${what} warns once`)
      assert.match(warnings[0], pattern, `${what} says why`)
    }
    // An abandoned load (superseded skin) is not a fault worth a warning.
    warnings.length = 0
    const abort = new AbortController()
    abort.abort()
    const aborted = async (_url, { signal }) => { signal.throwIfAborted(); return ok() }
    assert.equal(await loadSurfaceMask(aborted, mask, abort.signal, decode), null)
    assert.equal(warnings.length, 0, 'an abort stays quiet')
  } finally {
    console.warn = warn
  }
  // `?surfaceMask=0` and the workbench's --no-surface-mask switch the mask off; the default draws it.
  assert.equal(heroSurfaceMaskOn(), true)
  assert.equal(setHeroSurfaceMask(false), false)
  assert.equal(heroSurfaceMaskOn(), false)
  assert.equal(setHeroSurfaceMask(true), true)
})

test('a phone uploads the 2048 surface mask from its 1024 mip; other tiers keep 2048 (#584)', () => {
  const side = 2048
  const mask = new Uint8Array(side * side * 4)
  // A one-pixel checker in R: every 2 x 2 box averages to 128 on the 1024 level.
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) mask[(y * side + x) * 4] = (x + y) & 1 ? 255 : 0
  const bytes = ({ levels }) => levels.reduce((sum, level) => sum + level.byteLength, 0)
  assert.equal(setHeroSurfaceMaskTier(true), PHONE_SURFACE_MASK_SIDE)
  const phone = surfaceMaskLevels(mask, side, PHONE_SURFACE_MASK_SIDE)
  assert.equal(phone.side, 1024)
  assert.equal(phone.levels[0].byteLength, 1024 * 1024 * 4)
  assert.equal(phone.levels.length, 11, '1024 down to 1')
  assert.equal(phone.levels[0][0], 128, 'level 0 is the box-filtered 1024 mip, not a crop')
  assert.ok(bytes(phone) < 5.6e6, `phone mask ${bytes(phone)} bytes`)
  assert.equal(setHeroSurfaceMaskTier(false), 4096)
  const desk = surfaceMaskLevels(mask, side, 4096)
  assert.equal(desk.side, 2048)
  assert.equal(desk.levels[0], mask, 'desktop uploads the mask itself')
  assert.ok(bytes(desk) > 22e6, `desktop mask ${bytes(desk)} bytes`)
  // A mask already within the cap is never upscaled or dropped.
  assert.equal(surfaceMaskLevels(new Uint8Array(512 * 512 * 4), 512, PHONE_SURFACE_MASK_SIDE).side, 512)
})

test('masked trim takes no paint crash wrinkle or scrape, and piano-black trim is satin-gloss (#584)', () => {
  assert.ok(HERO_SHADER.includes('let paintShare = 1.0 - trimAmt;'), 'shader defines paintShare from trimAmt')
  for (const name of ['foldAmt', 'scrapeCore', 'steelStreak']) {
    assert.match(HERO_SHADER, new RegExp(`let ${name} = [^\\n]*\\* paintShare;`), `shader keeps masked trim out of ${name}`)
  }
  for (const part of ['mix(trimPreset.coatRoughness, .14, gloss)', 'mix(trimPreset.roughness, .28, gloss)', 'mix(trimPreset.coatWeight, .35, gloss)']) {
    assert.ok(HERO_SHADER.includes(part), `Shadowline trim: ${part}`)
  }
})

/** A side x side mask grid: one chart (0) everywhere, or -1 where `outside(x, y)`. */
function maskGrid(side, outside = () => false) {
  const chart = new Int32Array(side * side)
  const pixels = []
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const i = y * side + x
    chart[i] = outside(x, y) ? -1 : 0
    if (chart[i] === 0) pixels.push(i)
  }
  return { side, chart, pixels }
}

test('mask trim follows the 4K texture inside a band along the label border, never the label staircase (#584)', () => {
  const band = MASK_TRIM_BAND
  // A 3 px trim-labelled strip (the facet staircase the A-pillar slash came from) over plain white paint stays paint.
  {
    const grid = maskGrid(64)
    const lum = new Float32Array(64 * 64).fill(230)
    const trimLabel = new Uint8Array(64 * 64)
    for (let y = 0; y < 64; y++) for (let x = 30; x < 33; x++) trimLabel[y * 64 + x] = 1
    const trim = maskTrim({ ...grid, lum, trimLabel })
    assert.equal(Math.max(...grid.pixels.map((i) => trim[i])), 0, 'a mislabelled trim strip over white paint')
  }
  // Paint labels left of x = 32, trim right of it. The texture's own border (lum 230 -> 60 over x 26..34) is drawn,
  // a dark shadow deep in paint stays paint and a bright highlight deep in trim stays trim.
  {
    const grid = maskGrid(80)
    const lum = new Float32Array(80 * 80)
    const trimLabel = new Uint8Array(80 * 80)
    for (let y = 0; y < 80; y++) for (let x = 0; x < 80; x++) {
      const i = y * 80 + x
      lum[i] = x <= 26 ? 230 : x >= 34 ? 60 : 230 - (x - 26) * 170 / 8
      trimLabel[i] = x >= 32 ? 1 : 0
    }
    lum[40 * 80 + 10] = 40 // shadow, 22 px from any trim label
    lum[40 * 80 + 60] = 245 // highlight, 28 px from any paint label
    const trim = maskTrim({ ...grid, lum, trimLabel })
    const row = Array.from({ length: 80 }, (_, x) => trim[20 * 80 + x])
    assert.equal(row[24], 0)
    assert.equal(row[36], 1)
    for (let x = 25; x < 36; x++) assert.ok(row[x + 1] >= row[x], `trim rises with the texture across the border at x = ${x}`)
    assert.ok(row[30] > 0.2 && row[30] < 0.8, `the border itself is anti-aliased from luminance: ${row[30]}`)
    assert.equal(trim[40 * 80 + 10], 0, 'a dark shadow on paint far from trim labels stays paint')
    assert.equal(trim[40 * 80 + 60], 1, 'a bright highlight deep inside trim stays trim')
    assert.ok(32 - band < 24 && 32 + band > 36, 'the band covers the border ramp')
  }
  // Paint the texture shades grey toward a sill (lum 128, as on the patrol's rocker and the steiner's wing underside)
  // with a few dark trim-labelled spots along its lower edge: the spots are trim, the shaded paint round them is not.
  // A fixed 185..115 ramp grew a trim tooth round every spot (#584 sawtooth).
  {
    const grid = maskGrid(96)
    const lum = new Float32Array(96 * 96).fill(128)
    const trimLabel = new Uint8Array(96 * 96)
    for (const x0 of [10, 40, 70]) for (let y = 92; y < 96; y++) for (let x = x0; x < x0 + 6; x++) {
      lum[y * 96 + x] = 30
      trimLabel[y * 96 + x] = 1
    }
    // Shaded paint the labels call trim (the facet staircase) beside one spot: it looks like the paint, so it is paint.
    for (let y = 88; y < 92; y++) for (let x = 40; x < 46; x++) trimLabel[y * 96 + x] = 1
    const trim = maskTrim({ ...grid, lum, trimLabel })
    let teeth = 0
    for (const i of grid.pixels) if (lum[i] > 100 && trim[i] > 0.5) teeth++
    assert.equal(teeth, 0, `shaded paint beside dark trim spots reads as trim at ${teeth} px`)
    assert.equal(trim[94 * 96 + 12], 1, 'the dark spot itself is trim')
  }
  // White paint (247) shaded toward an arch lip whose facets the labels call trim but whose texels are shaded paint
  // (203, as on the steiner's front arch): 44 apart is shading on bright paint, not trim. The old rule drew a black
  // blob on the wing above the arch (#584).
  {
    const grid = maskGrid(96)
    const lum = new Float32Array(96 * 96).fill(247)
    const trimLabel = new Uint8Array(96 * 96)
    for (let y = 70; y < 96; y++) for (let x = 0; x < 96; x++) lum[y * 96 + x] = y < 80 ? 210 : 203
    for (let y = 80; y < 96; y++) for (let x = 0; x < 96; x++) trimLabel[y * 96 + x] = 1
    const trim = maskTrim({ ...grid, lum, trimLabel })
    let dark = 0
    for (const i of grid.pixels) if (!trimLabel[i] && trim[i] > 0.1) dark++
    assert.equal(dark, 0, `shaded white paint beside paint-coloured trim labels reads as trim at ${dark} px`)
  }
  // The chart's edge is a wall, not paint: a trim strip against glass reads deep however bright the texel.
  {
    const grid = maskGrid(64, (x) => x < 4)
    const lum = new Float32Array(64 * 64).fill(240)
    const trimLabel = new Uint8Array(64 * 64)
    for (let y = 0; y < 64; y++) for (let x = 4; x < 4 + band + 2; x++) trimLabel[y * 64 + x] = 1
    const trim = maskTrim({ ...grid, lum, trimLabel })
    assert.equal(trim[30 * 64 + 4], 1, 'the trim pixel against the chart edge')
  }
})

test('mask trim along a chart edge follows the coarse faces, not a ragged texture line on the fold (#584 rocker)', () => {
  // A side chart whose lower edge is the sill turning under (rows under 4 are another chart). The coarse trim faces
  // make a straight 2 px line along the edge; the texture draws the turn as a dark line 0-4 px thick that changes
  // every 6 px and, every 18 px, a dark chip 4 px tall over the paint (the 0-4 px sliver the steiner's rocker drew);
  // the labels follow the coarse faces. A chip taller than MASK_EDGE_COARSE is still drawn from the texture.
  const side = 96, edge = 4
  const grid = maskGrid(side, (x, y) => y < edge)
  const lum = new Float32Array(side * side).fill(NaN)
  const trimLabel = new Uint8Array(side * side), coarseTrim = new Uint8Array(side * side)
  for (const i of grid.pixels) {
    const x = i % side, y = (i - x) / side, depth = y - edge
    const line = [0, 4, 1, 3][Math.floor(x / 6) % 4], chip = x % 18 < 4 ? MASK_EDGE_COARSE : 0
    lum[i] = depth < Math.max(line, chip) ? 25 : 232
    trimLabel[i] = coarseTrim[i] = depth < 2 ? 1 : 0
  }
  const trim = maskTrim({ ...grid, lum, trimLabel, coarseTrim, coarseEdge: () => true })
  const heights = new Set()
  for (let x = 0; x < side; x++) {
    let h = 0
    for (let y = edge; y < side; y++) if (trim[y * side + x] > 0.5) h++
    heights.add(h)
  }
  assert.deepEqual([...heights], [2], `the trim along the edge is the coarse 2 px line in every column, not ${[...heights]} px`)
  // Away from the edge the texture still draws the border: a dark band ending 12 px in, over coarse paint.
  const deep = new Float32Array(side * side).fill(NaN)
  for (const i of grid.pixels) { const y = Math.floor(i / side); deep[i] = y - edge < 12 ? 30 : 232 }
  const labels = new Uint8Array(side * side)
  for (const i of grid.pixels) labels[i] = Math.floor(i / side) - edge < 10 ? 1 : 0
  const inner = maskTrim({ ...grid, lum: deep, trimLabel: labels, coarseTrim: new Uint8Array(side * side), coarseEdge: () => true })
  assert.equal(inner[(edge + MASK_EDGE_COARSE + 4) * side + 40], 1, 'texture trim past the edge band')
  assert.equal(inner[(edge + 1) * side + 40], 0, 'the edge band takes the coarse paint')
})

test('mask speck pruning keeps whole panel gaps and drops badge letters, dots and edge outlines (#584)', () => {
  const side = 200
  const grid = maskGrid(side)
  const at = (x, y) => y * side + x
  const shut = new Float32Array(side * side)
  const edgeDistance = new Uint8Array(side * side).fill(8)
  // A door gap whose strength flickers above and below what reads as a line, 120 px long.
  for (let y = 20; y < 140; y++) shut[at(20, y)] = y % 9 < 4 ? 0.04 : 0.6
  // Two rows of badge letters 41 x 2, a row apart.
  for (const y0 of [40, 43]) for (let y = y0; y < y0 + 2; y++) for (let x = 60; x < 101; x++) shut[at(x, y)] = 1
  // A dot with a soft rim.
  for (let y = 80; y < 84; y++) for (let x = 60; x < 64; x++) shut[at(x, y)] = 1
  shut[at(59, 81)] = 0.01
  // An outline 150 px along a chart edge whose bumps reach past the edge ramp.
  for (let x = 30; x < 180; x++) { shut[at(x, 180)] = 0.3; edgeDistance[at(x, 180)] = 3 }
  for (const x of [60, 100, 140]) for (let y = 174; y < 180; y++) shut[at(x, y)] = 1
  const before = shut.slice()
  const pruned = pruneMaskSpecks({ ...grid, values: shut, edgeDistance })
  assert.equal(pruned, 4, 'two badge rows, the dot and the edge outline')
  for (let y = 20; y < 140; y++) assert.equal(shut[at(20, y)], before[at(20, y)], `the door gap stays whole at y = ${y}`)
  assert.equal(shut[at(80, 41)] + shut[at(80, 44)], 0, 'badge letters')
  assert.equal(shut[at(61, 81)] + shut[at(59, 81)], 0, 'the dot and its rim')
  assert.equal(shut[at(100, 180)] + shut[at(100, 176)], 0, 'the edge outline and its bumps')
  // A small trim island touching a coarse pixel (`keep`) stays.
  const trim = new Float32Array(side * side)
  for (let y = 10; y < 14; y++) for (let x = 150; x < 154; x++) trim[at(x, y)] = 1
  pruneMaskSpecks({ ...grid, values: trim, keep: (i) => i === at(150, 10), threshold: 0.1, minSpan: 16, edgeShare: Infinity })
  assert.equal(trim[at(152, 12)], 1, 'kept beside a coarse pixel')
  pruneMaskSpecks({ ...grid, values: trim, threshold: 0.1, minSpan: 16, edgeShare: Infinity })
  assert.equal(trim[at(152, 12)], 0, 'cleared alone')
})

/**
 * A flat sheet in z = 0 of unit cells, `w` x `h`, two triangles a cell, with each cell's part and label from
 * `cell(x, y)` ([part, label]) and its height from `lift(x, y)` (z of each vertex).
 */
function sheet(w, h, cell, lift = () => 0) {
  const positions = [], indices = [], parts = [], labels = []
  for (let y = 0; y <= h; y++) for (let x = 0; x <= w; x++) positions.push(...(Array.isArray(lift(x, y)) ? lift(x, y) : [x, y, lift(x, y)]))
  const v = (x, y) => y * (w + 1) + x
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [part, label] = cell(x, y)
    indices.push(v(x, y), v(x + 1, y), v(x + 1, y + 1), v(x, y), v(x + 1, y + 1), v(x, y + 1))
    parts.push(part, part)
    labels.push(label, label)
  }
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices), parts: Uint8Array.from(parts), labels: Uint8Array.from(labels) }
}

test('shut lines run whole and straight along flush panel-part borders, never on glass, creases or a bolt-on foot (#584)', () => {
  const { DOOR_FL, FENDER_FL, GLASS_FIXED, BODY } = HERO_PART_ID
  // A door and a fender meeting along a one-cell zigzag (the reduction's staircase), glass along the top, and a small
  // body-shell island (a mirror foot) on the door.
  const mesh = sheet(40, 24, (x, y) => y >= 20 ? [GLASS_FIXED, 1]
    : x >= 6 && x < 9 && y >= 12 && y < 15 ? [BODY, 0]
    : [x < 20 + (y % 2) ? DOOR_FL : FENDER_FL, 0])
  const lines = heroShutLines(mesh)
  assert.equal(lines.length, 1, `one gap: ${JSON.stringify(lines.map((l) => l.parts))}`)
  const [line] = lines
  assert.deepEqual(line.parts, [DOOR_FL, FENDER_FL])
  const ys = line.points.map((p) => p[1])
  assert.ok(Math.min(...ys) < 0.5 && Math.max(...ys) > 19.5, `the gap runs the door's whole height: ${Math.min(...ys)}..${Math.max(...ys)}`)
  const inner = line.points.filter((p) => p[1] > 3 && p[1] < 17)
  assert.ok(inner.every((p) => Math.abs(p[0] - 20.5) < 0.2), `smoothed straight through the zigzag: ${inner.map((p) => p[0].toFixed(2))}`)
  // Coverage: full along the whole gap, none a cell off it, none inside the door.
  // Every point between the line's own samples, end to end, and a straight run beside the smoothed middle.
  const along = [], off = []
  for (let k = 1; k < line.points.length; k++) for (const t of [0, 0.5]) along.push(...line.points[k-1].map((x, i) => x + (line.points[k][i] - x) * t))
  for (let y = 3; y < 17; y += 0.1) { along.push(20.5, y, 0); off.push(21.5, y, 0, 12, y, 0) }
  const up = (n) => Float32Array.from({ length: n * 3 }, (_, i) => i % 3 === 2 ? 1 : 0)
  const onGap = shutLineCoverage(lines, Float32Array.from(along), up(along.length / 3), new Float32Array(along.length / 3).fill(0.13))
  assert.ok(Math.min(...onGap) > 0.99, `continuous: min coverage ${Math.min(...onGap)}`)
  const offGap = shutLineCoverage(lines, Float32Array.from(off), up(off.length / 3), new Float32Array(off.length / 3).fill(0.13))
  assert.equal(Math.max(...offGap), 0, 'nothing a cell away or on a panel interior')
  const edge = shutLineCoverage(lines, Float32Array.from([20.5 + SHUT_HALF_WIDTH, 10, 0]), up(1), Float32Array.of(0.13))
  assert.ok(edge[0] > 0.4 && edge[0] < 0.6, `anti-aliased at the half width: ${edge[0]}`)
  // A door folding 90 degrees onto its neighbour is a crease, not a gap.
  const fold = sheet(40, 10, (x) => [x < 20 ? DOOR_FL : FENDER_FL, 0], (x, y) => x <= 20 ? [x, y, 0] : [20, y, x - 20])
  assert.equal(heroShutLines(fold).length, 0, 'a 90-degree border draws no line')
  // A part border on trim draws (the mask hides it under black trim); a border with a lamp or glass never does.
  const glassOnly = sheet(40, 10, (x) => [x < 20 ? DOOR_FL : GLASS_FIXED, x < 20 ? 0 : 1])
  assert.equal(heroShutLines(glassOnly).length, 0, 'a panel against glass')
})

test('bolt-on islands are small single-host parts; panels and seam crumbs are not (#584)', () => {
  const { DOOR_FL, FENDER_FL, BODY } = HERO_PART_ID
  const mesh = sheet(40, 20, (x, y) => x >= 6 && x < 12 && y >= 8 && y < 14 ? [BODY, 0] : x === 30 && y === 3 ? [BODY, 0] : [x < 20 ? DOOR_FL : FENDER_FL, 0])
  const islands = boltOnIslands(mesh)
  assert.equal(islands.length, 1, 'the 36-cell foot; the 1-cell crumb is under BOLT_ON_MIN_AREA')
  assert.equal(islands[0].length, 72)
  assert.ok(islands[0].every((f) => mesh.parts[f] === BODY))
})

test('glass fairing (GLASS_FAIRING) smooths ripples inside a pane and keeps a 60-degree crease sharp (#584)', () => {
  const w = 30, h = 20
  const points = [], truth = [], links = []
  const id = (x, y) => y * w + x
  const fold = [Math.sin(Math.PI / 3), 0, Math.cos(Math.PI / 3)]
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    points.push(x, y, 0)
    truth.push(...(x < 15 ? [0, 0, 1] : fold))
    const near = []
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy
      if ((dx || dy) && xx >= 0 && yy >= 0 && xx < w && yy < h) near.push(id(xx, yy))
    }
    links.push(Int32Array.from(near))
  }
  // Ripples of about 6 degrees, three cells across: the source's crumpled foil.
  const noisy = new Float32Array(w * h * 3)
  for (let k = 0; k < w * h; k++) {
    const x = k % w, y = Math.floor(k / w)
    const n = truth.slice(k * 3, k * 3 + 3).map((c, i) => c + (i === 0 ? 0.1 * Math.sin(x * 2.1 + y) : i === 1 ? 0.1 * Math.cos(y * 1.9 - x) : 0))
    const len = Math.hypot(...n)
    noisy.set(n.map((c) => c / len), k * 3)
  }
  const faired = fairNormals({ normals: noisy, points: Float32Array.from(points), links, ...GLASS_FAIRING })
  const error = (normals) => {
    let sum = 0, count = 0
    for (let k = 0; k < w * h; k++) {
      const x = k % w
      if (x === 14 || x === 15) continue
      const c = normals[k*3] * truth[k*3] + normals[k*3+1] * truth[k*3+1] + normals[k*3+2] * truth[k*3+2]
      sum += Math.acos(Math.min(1, c)) ** 2
      count++
    }
    return Math.sqrt(sum / count) * 180 / Math.PI
  }
  assert.ok(error(faired) < error(noisy) / 3, `ripples smoothed: ${error(noisy).toFixed(2)} to ${error(faired).toFixed(2)} degrees`)
  // Across the crease the two sides stay 60 degrees apart.
  for (let y = 2; y < h - 2; y++) {
    const a = faired.subarray(id(14, y) * 3, id(14, y) * 3 + 3), b = faired.subarray(id(15, y) * 3, id(15, y) * 3 + 3)
    const angle = Math.acos(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * 180 / Math.PI
    assert.ok(angle > 55, `the crease holds at y = ${y}: ${angle.toFixed(1)} degrees`)
  }
})

test('cabin vertices that reach the exterior skin are set back CABIN_TUCK inside it (#584)', () => {
  // A flat roof in z = 0 facing +z; cabin points above it, on it and well below it.
  const roof = sheet(10, 10, () => [HERO_PART_ID.BODY, 0])
  const cabin = [{ p: [5, 5, 0.4], n: [0, 0, -1] }, { p: [3, 3, 0], n: [0, 0, -1] }, { p: [6, 6, -2], n: [0, 0, -1] }]
  const tucked = tuckHeroCabin(cabin, roof)
  assert.ok(Math.abs(tucked[0].p[2] + CABIN_TUCK) < 0.02, `poking through: ${tucked[0].p[2]}`)
  assert.ok(Math.abs(tucked[1].p[2] + CABIN_TUCK) < 0.02, `coplanar: ${tucked[1].p[2]}`)
  assert.deepEqual(tucked[2].p, [6, 6, -2], 'one well inside stays')
  // float16 steps are 0.125 at 128 and up: a tuck at x 150 must not round back onto the skin.
  const far = sheet(4, 4, () => [HERO_PART_ID.BODY, 0], (x, y) => [150 + x, y, 0])
  const [deep] = tuckHeroCabin([{ p: [152, 2, 0.05], n: [0, 0, -1] }], far)
  assert.ok(deep.p[2] <= -CABIN_TUCK + 0.07, `after float16 rounding at x 150: ${deep.p[2]}`)
})

test('cabin triangles spanning a concave skin are tucked between their corners, and a move never crosses a thin wall (#584)', () => {
  // A valley: two planes falling 2 cells to a fold along y = 5 (the cowl under a hood's rear edge, a tailgate's dish),
  // skin facing +z. A flat cabin triangle at z = -0.8 has its corners well inside but its middle out through the fold.
  const valley = sheet(10, 10, () => [HERO_PART_ID.BODY, 0], (x, y) => [x, y, -2 + Math.abs(y - 5) * 0.4])
  const skinZ = (y) => -2 + Math.abs(y - 5) * 0.4
  const corners = [{ p: [1, 0.5, -1.6], n: [0, 0, -1] }, { p: [9, 0.5, -1.6], n: [0, 0, -1] }, { p: [5, 9.5, -1.6], n: [0, 0, -1] }]
  for (const { p } of corners) assert.ok(p[2] < skinZ(p[1]) - CABIN_TUCK, 'every corner starts inside the skin')
  // Depth inside the skin (negative: out through it) at every point of a 10-step grid over the triangle.
  const depths = (vs) => {
    const out = []
    for (let a = 0; a <= 10; a++) for (let b = 0; a + b <= 10; b++) {
      const w = [1 - (a + b) / 10, a / 10, b / 10]
      const p = [0, 1, 2].map((i) => vs.reduce((sum, v, k) => sum + v.p[i] * w[k], 0))
      out.push(skinZ(p[1]) - p[2])
    }
    return out
  }
  assert.ok(Math.min(...depths(corners)) < 0, 'the middle starts out through the fold')
  assert.ok(Math.min(...depths(tuckHeroCabin(corners, valley))) < 0, 'testing corners alone leaves it poking out')
  const tucked = tuckHeroCabin(corners, valley, [[0, 1, 2]])
  assert.ok(Math.min(...depths(tucked)) > CABIN_TUCK * 0.45, `every sample sits inside: ${Math.min(...depths(tucked)).toFixed(3)}`)
  assert.equal(tucked.stats.poking, 0)
  assert.ok(tucked.every((v, k) => Math.hypot(...v.p.map((x, i) => x - corners[k].p[i])) <= CABIN_TUCK_MAX + 1e-6), 'no move past CABIN_TUCK_MAX')
  // A thin wall: a slab 0.6 cells thick (a pillar). A vertex through its outer face must not be pushed through the
  // inner one, and one far outside moves no more than CABIN_TUCK_MAX.
  const top = sheet(8, 8, () => [HERO_PART_ID.BODY, 0])
  const under = sheet(8, 8, () => [HERO_PART_ID.BODY, 0], (x, y) => [8 - x, y, -0.6])
  const slab = {
    positions: Float32Array.from([...top.positions, ...under.positions]),
    indices: Uint32Array.from([...top.indices, ...Array.from(under.indices, (i) => i + top.positions.length / 3)]),
    labels: Uint8Array.from([...top.labels, ...under.labels]),
  }
  const [inWall, far] = tuckHeroCabin([{ p: [4, 4, 0.1], n: [0, 0, -1] }, { p: [2, 2, 5], n: [0, 0, -1] }], slab)
  assert.ok(inWall.p[2] < 0 && inWall.p[2] > -0.6, `kept inside the wall: ${inWall.p[2]}`)
  assert.ok(5 - far.p[2] <= CABIN_TUCK_MAX + 1e-6, `capped: moved ${5 - far.p[2]}`)
})

/** Eight-connected components of `values > threshold` on a `side` grid, with their bounding-box spans. */
function gapComponents(side, values, threshold) {
  const seen = new Uint8Array(side * side), spans = []
  for (let start = 0; start < side * side; start++) {
    if (seen[start] || !(values[start] > threshold)) continue
    const stack = [start]
    seen[start] = 1
    let x0 = side, x1 = 0, y0 = side, y1 = 0
    while (stack.length) {
      const i = stack.pop(), x = i % side, y = (i - x) / side
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy, j = yy * side + xx
        if (xx < 0 || yy < 0 || xx >= side || yy >= side || seen[j] || !(values[j] > threshold)) continue
        seen[j] = 1
        stack.push(j)
      }
    }
    spans.push(Math.max(x1 - x0, y1 - y0) + 1)
  }
  return spans
}

test('the stored shut-line mask keeps whole gaps and no component under MASK_SHUT_MIN_SPAN pixels (#584)', () => {
  // A 200-pixel gap, a 40-pixel gap cut by black trim into a 30 and a 6 pixel piece, and a row of 3-pixel dots (a gap
  // drawn on a squeezed chart rim with an isotropic footprint).
  const side = 220
  const at = (x, y) => y * side + x
  const pixels = Array.from({ length: side * side }, (_, i) => i)
  const chart = new Int32Array(side * side)
  const shut = new Float32Array(side * side), trim = new Float32Array(side * side)
  for (let x = 10; x < 210; x++) shut[at(x, 20)] = shut[at(x, 21)] = 1
  for (let x = 10; x < 50; x++) shut[at(x, 60)] = 1
  for (let x = 40; x < 44; x++) trim[at(x, 60)] = 1
  for (let x = 10; x < 200; x += 6) for (let k = 0; k < 3; k++) shut[at(x + k, 100)] = 0.9
  const gap = shutMaskValues({ side, pixels, chart, shut, trim: (i) => trim[i] })
  const spans = gapComponents(side, gap, 0.08)
  assert.deepEqual(spans.sort((a, b) => a - b), [30, 200], `components at the 8% check: ${spans}`)
  assert.equal(gap[at(100, 20)], 1, 'a whole gap is stored at full darkness (MASK_SHUT_GAIN 1)')
  assert.ok(spans.every((span) => span >= MASK_SHUT_MIN_SPAN))
})

test('a squeezed chart rim draws a gap as one fainter continuous line, not a row of dots (#584)', () => {
  // A gap along x at y = 0 on a plane facing +z. Mask pixels step 0.05 cells along the gap and 1.2 cells across it.
  const lines = [{ points: [[0, 0, 0], [20, 0, 0]], closed: false, parts: [0, 5], panels: [0, 5] }]
  const points = [], normals = [], pixel = [], axes = []
  for (let k = 0; k < 200; k++) for (const across of [-1.2, 0, 1.2]) {
    points.push(5 + k * 0.05, across + 0.37 * Math.sin(k * 1.7), 0)
    normals.push(0, 0, 1)
    pixel.push(Math.sqrt(0.05 * 1.2))
    axes.push(0.05, 0, 0, 0, 1.2, 0)
  }
  const middle = (cover) => Array.from({ length: 200 }, (_, k) => Math.max(cover[k * 3], cover[k * 3 + 1], cover[k * 3 + 2]))
  const iso = middle(shutLineCoverage(lines, Float32Array.from(points), Float32Array.from(normals), Float32Array.from(pixel)))
  assert.ok(iso.some((c) => c < 0.08) && iso.some((c) => c > 0.5), 'an isotropic footprint drops in and out (the old stipple)')
  const across = middle(shutLineCoverage(lines, Float32Array.from(points), Float32Array.from(normals), Float32Array.from(pixel), Float32Array.from(axes)))
  const expected = 2 * SHUT_HALF_WIDTH / 1.2
  assert.ok(across.every((c) => Math.abs(c - expected) < 0.02 || c === 0 && false), `steady ${expected.toFixed(3)}: ${Math.min(...across).toFixed(3)}..${Math.max(...across).toFixed(3)}`)
  // A pixel of another part than the line's panels never draws it.
  const off = shutLineCoverage(lines, Float32Array.of(10, 0, 0), Float32Array.of(0, 0, 1), Float32Array.of(0.1), null, Uint8Array.of(3))
  assert.equal(off[0], 0)
})

test('shut lines meet cleanly at junctions, keep short connectors, clip only the twinned stretch and skip hidden borders (#584)', () => {
  const { DOOR_FL, DOOR_RL, FENDER_FL, BODY, HOOD } = HERO_PART_ID
  const P = (line, k) => line.points[k]
  const distanceTo = (line, p) => Math.min(...line.points.slice(1).map((q, k) => {
    const a = line.points[k], ab = q.map((x, i) => x - a[i]), ap = p.map((x, i) => x - a[i])
    const t = Math.max(0, Math.min(1, (ab[0] * ap[0] + ab[1] * ap[1] + ab[2] * ap[2]) / Math.max(ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2, 1e-12)))
    return Math.hypot(...ap.map((x, i) => x - ab[i] * t))
  }))
  // A T: front and rear doors side by side over a sill (BODY). Their shared border (x = 20, zigzagging) ends on the
  // sill line (y = 6) and must touch it, with the sill running straight through the junction.
  const tee = sheet(40, 20, (x, y) => y < 6 ? [BODY, 0] : [x < 20 + (y % 2) ? DOOR_FL : DOOR_RL, 0])
  const lines = heroShutLines(tee)
  const sill = lines.find((l) => l.panels.includes(BODY))
  const door = lines.find((l) => !l.panels.includes(BODY))
  assert.ok(sill && door, JSON.stringify(lines.map((l) => l.panels)))
  assert.ok(Math.min(...sill.points.map((p) => p[0])) < 0.5 && Math.max(...sill.points.map((p) => p[0])) > 39.5, 'the sill line runs through the junction')
  assert.ok(sill.points.every((p) => Math.abs(p[1] - 6) < 0.05), 'and stays straight across it')
  const end = [P(door, 0), P(door, door.points.length - 1)].sort((a, b) => a[1] - b[1])[0]
  assert.ok(distanceTo(sill, end) < 0.01, `the door gap ends on the sill line: ${distanceTo(sill, end)}`)
  // A one-cell sliver of BODY between a hood and a fender along half their border: the hood/body line along it stays,
  // the fender/body line keeps its own stretch past the sliver and loses only the twinned one.
  const sliver = sheet(40, 20, (x, y) => x < 20 ? [HOOD, 0] : x === 20 && y < 10 ? [BODY, 0] : [FENDER_FL, 0])
  const sl = heroShutLines(sliver)
  const fender = sl.filter((l) => l.panels.includes(FENDER_FL))
  const reach = (l) => [Math.min(...l.points.map((p) => p[1])), Math.max(...l.points.map((p) => p[1]))]
  assert.ok(fender.some((l) => reach(l)[1] > 19.5 && reach(l)[0] < 10.5), `the fender's own stretch survives: ${JSON.stringify(sl.map((l) => [l.panels, reach(l)]))}`)
  for (const l of sl) for (const other of sl) {
    if (l === other) continue
    const twinned = l.points.filter((p) => p[1] > 1 && p[1] < 9 && distanceTo(other, p) < 0.5).length
    assert.ok(twinned < 3, 'no two lines run doubled along the sliver')
  }
  // A short connector between two junctions stays: two door seams 3 cells apart joined along the sill.
  const step = sheet(30, 12, (x, y) => y < 4 ? [BODY, 0] : [x < 12 ? DOOR_FL : x < 15 ? DOOR_RL : HOOD, 0])
  const sillPieces = heroShutLines(step).filter((l) => l.panels.includes(BODY))
  const covered = (x) => sillPieces.some((l) => distanceTo(l, [x, 4, 0]) < 0.05)
  assert.ok([0.5, 12.5, 13.5, 14.5, 29.5].every(covered), 'the sill gap is whole, through the 3-cell connector')
  // A border whose two faces the mask leaves out (inside a wheel well) draws nothing.
  const visible = Uint8Array.from(tee.labels, (_, f) => Math.floor(f / 2) % 40 < 30 ? 1 : 0)
  const hiddenSide = heroShutLines({ ...tee, visible })
  assert.ok(hiddenSide.every((l) => l.points.every((p) => p[0] < 30.5)), 'no line over hidden faces')
})

test('triangleDistance measures to the face, not its box (#584)', () => {
  const a = [0, 0, 0], b = [10, 0, 0], c = [0, 10, 0]
  assert.equal(triangleDistance([2, 2, 3], a, b, c), 3)
  assert.ok(Math.abs(triangleDistance([8, 8, 0], a, b, c) - Math.hypot(3, 3)) < 1e-9, 'beyond the hypotenuse, inside the box')
  assert.equal(triangleDistance([-4, 0, 3], a, b, c), 5)
})

test('surfaceMask drops quad-seam UV jumps to mip 0 and caps smooth footprints at 1.5 texels (#584)', () => {
  assert.match(HERO_SHADER, /let texelSize = 1\.0 \/ f32\(textureDimensions\(surfaceMask\)\.x\);/)
  assert.match(HERO_SHADER, /let gradMax = max\(length\(atlasDx\), length\(atlasDy\)\);/)
  assert.match(HERO_SHADER, /let footprint = select\(min\(1\.0, \(1\.5 \* texelSize\) \/ max\(gradMax, 1e-7\)\), 0\.0, gradMax > 6\.0 \* texelSize\);/)
  assert.doesNotMatch(HERO_SHADER, /\(4\.0\/f32\(textureDimensions\(surfaceMask\)\.x\)\)/)
})

test('Early-Z solid entry points omit discard while carved entry points evaluate occStatus before material (#584, #1141)', () => {
  assert.doesNotMatch(HERO_SHADER, /fn hasBaselineSupport\(/)
  assert.doesNotMatch(HERO_SHADER, /fn supportedCell\(/)
  for (const fn of ['colourSolid', 'colourVelSolid', 'auxSolid']) {
    const idx = HERO_SHADER.indexOf(`@fragment fn ${fn}(`)
    assert.ok(idx >= 0, `missing Early-Z fragment entrypoint ${fn}`)
    const next = HERO_SHADER.indexOf('@fragment fn ', idx + 12)
    const body = next > idx ? HERO_SHADER.slice(idx, next) : HERO_SHADER.slice(idx, idx + 400)
    assert.doesNotMatch(body, /\bdiscard\b/, `${fn} must preserve Early-Z (zero discard)`)
  }
  for (const fn of ['colour', 'colourVel', 'aux', 'probe']) {
    const idx = HERO_SHADER.indexOf(`@fragment fn ${fn}(`)
    assert.ok(idx >= 0, `missing fragment entrypoint ${fn}`)
    const body = HERO_SHADER.slice(idx, idx + 320)
    const keepPos = body.indexOf('let status = occStatus(in,front);')
    const matPos = body.indexOf('var m = material(in,front);')
    assert.ok(keepPos >= 0 && matPos > keepPos, `${fn} must evaluate occStatus() before material()`)
  }
  const size = [12, 12, 12]
  const kinds = new Uint8Array(12 * 12 * 12)
  // Solid backing strip along x = 2..=4, y = 2..=4, z = 2 (floating quad at z=10 stays unsupported, straddling tri clears all 3 verts).
  for (let y = 2; y <= 4; y++) for (let x = 2; x <= 4; x++) kinds[(y * 12 + 2) * 12 + x] = 1
  const backing = heroSurfaceOccupancy({ size, kinds })
  const atlas = new Uint8Array(128 * 128 * 4)
  const packed = packHeroMesh({
    vertices: Float32Array.of(
      // Supported tri corners (0,1,2)
      2.5, 2.5, 2.5, 0, 0, 1, 0, 0,
      3.5, 2.5, 2.5, 0, 0, 1, 0, 0,
      3.0, 3.5, 2.5, 0, 0, 1, 0, 0,
      // Floating unsupported tri corners (3,4,5)
      2.5, 2.5, 10.5, 0, 0, 1, 0, 0,
      3.5, 2.5, 10.5, 0, 0, 1, 0, 0,
      3.0, 3.5, 10.5, 0, 0, 1, 0, 0,
      // Straddling tri corners (6,7,8): v6 & v7 sit inside backing x=2..3,y=2..4, v8 sits far outside at x=10
      2.5, 2.5, 2.5, 0, 0, 1, 0, 0,
      3.5, 2.5, 2.5, 0, 0, 1, 0, 0,
      10.5, 2.5, 2.5, 0, 0, 1, 0, 0,
    ),
    tags: Uint8Array.from({ length: 9 * 4 }, () => 0),
    ranges: Uint32Array.of(0, 9, 0, 0),
    indices: Uint16Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8),
    atlas,
  })
  const mesh = decodeMesh(packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength))
  const marked = markBaselineSupported(mesh.vertices.slice(), mesh.indices, backing, size)
  const flagAt = (i) => marked[i * 20 + 17]
  assert.ok([0, 1, 2].every((i) => (flagAt(i) & HERO_GPU_FLAG_BASELINE_SUPPORTED) !== 0), 'fully backed tri receives support bit')
  assert.ok([3, 4, 5].every((i) => (flagAt(i) & HERO_GPU_FLAG_BASELINE_SUPPORTED) === 0), 'floating tri keeps support bit clear')
  assert.ok([6, 7, 8].every((i) => (flagAt(i) & HERO_GPU_FLAG_BASELINE_SUPPORTED) === 0), 'straddling tri clears support bit on all 3 corners')
  const dirty = mesh.vertices.slice()
  dirty[17] |= HERO_GPU_FLAG_BASELINE_SUPPORTED
  assert.throws(() => markBaselineSupported(dirty, mesh.indices, backing, size), /reserved GPU flag bit 3/)
})

test('hiddenSurfaceFaces drops overhanging trim above 2.5 cells while preserving flush window trim and roof rails (#584)', () => {
  const chart = { surface: true, projected: (p) => [p[0], p[1]], depth: (p) => p[2] }
  const tri = (layer, pts) => ({ chart, layer, points: pts })
  // a) Proud overhanging L=2 trim (z=5, >2.5 cells ahead of L=0 paint at z=0) is hidden; L=0 paint behind it stays.
  const proud = [
    tri(0, [[0, 0, 0], [10, 0, 0], [0, 10, 0]]),
    tri(2, [[1, 1, 5], [4, 1, 5], [1, 4, 5]]),
  ]
  assert.deepEqual(hiddenSurfaceFaces(proud), [1])

  // b) Low-profile raised L=2 trim (z=1.5, <OVERHANG_GAP=2.5) overlapping ~3% of L=0 keeps both faces.
  const lowProfileOverlap = [
    tri(0, [[0, 0, 0], [10, 0, 0], [0, 10, 0]]),
    tri(2, [[1, 1, 1.5], [2.2, 1, 1.5], [1, 2.2, 1.5]]),
  ]
  assert.deepEqual(hiddenSurfaceFaces(lowProfileOverlap), [])

  // c) Recessed L=2 trim behind L=0 paint (>8% beaten) is hidden while front L=0 paint stays.
  const recessed = [
    tri(0, [[0, 0, 1], [10, 0, 1], [0, 10, 1]]),
    tri(2, [[1, 1, 0], [4, 1, 0], [1, 4, 0]]),
  ]
  assert.deepEqual(hiddenSurfaceFaces(recessed), [1])
})

test('source thickening turns a thin mirror blade into a housing about its own mid-plane, its mount kept (#584)', async () => {
  const { thickenBoxes } = await import('../sf/source-fair.mjs')
  // A blade 1.2 cells thick about y = 38 (tilted 0.05 a cell along x), out from a door at z = 8 to z = 1 on the near
  // side, mirrored on the far side of mid z = 40; and a door vertex below it that must not move.
  const points = []
  for (const side of [0, 1]) for (let x = 112; x <= 121; x++) for (let z = 1; z <= 8; z++) for (const dy of [-0.6, 0.6]) {
    points.push([x, 38 + 0.05 * (x - 116) + dy, side ? 80 - z : z])
  }
  points.push([116, 33, 8], [116, 33, 72])
  const posed = Float32Array.from(points.flat())
  const normals = new Float32Array(posed.length)
  points.forEach((p, i) => { normals[i * 3 + 1] = p[1] > 38 + 0.05 * (p[0] - 116) ? 1 : -1 })
  const before = posed.slice()
  const tip = points.findIndex((p) => p[0] === 117 && p[2] === 2 && p[1] > 38.05)
  normals.set([0.6, 0.8, 0], tip * 3)
  const { moved, reports } = thickenBoxes({ posed, normals, midZ: 40, specs: [{ box: [111, 122.5, 36.4, 39.6, 0.5, 8.5], mirror: true, axis: 'y', factor: 3.6, fade: { axis: 'z', full: 6.5, none: 8 } }] })
  assert.equal(reports.length, 2, 'the box and its mirror')
  const at = (x, z, top) => points.findIndex((p) => p[0] === x && p[2] === z && (p[1] > 38 + 0.05 * (x - 116)) === top)
  for (const z of [1, 72 + 7]) {
    const lo = at(116, z, false), hi = at(116, z, true)
    assert.ok(Math.abs(posed[hi * 3 + 1] - posed[lo * 3 + 1] - 1.2 * 3.6) < 1e-4, `the tip is 3.6x as thick at z = ${z}`)
    assert.ok(Math.abs((posed[hi * 3 + 1] + posed[lo * 3 + 1]) / 2 - 38) < 1e-4, 'about its own mid-plane')
  }
  const lo8 = at(116, 8, false), hi8 = at(116, 8, true)
  assert.ok(Math.abs(posed[hi8 * 3 + 1] - posed[lo8 * 3 + 1] - 1.2) < 1e-4, 'the mount on the door keeps its thickness')
  const door = points.length - 2
  for (const i of [door, door + 1]) assert.equal(posed[i * 3 + 1], before[i * 3 + 1], 'the door below the box stays')
  assert.equal(moved[door], 0)
  // A tilted normal takes the scale's inverse transpose: flatter along y, still unit length.
  const l = Math.hypot(0.6, 0.8 / 3.6)
  assert.ok(Math.abs(normals[tip * 3] - 0.6 / l) < 1e-5 && Math.abs(normals[tip * 3 + 1] - 0.8 / 3.6 / l) < 1e-5, 'normal')
  assert.throws(() => thickenBoxes({ posed, normals, midZ: 40, specs: [{ box: [0, 1, 0, 1, 0, 1], factor: 2 }] }), /has 0 vertices/)
})

test('lampSpill counts a LAMP label over bright paint and ignores a highlight inside the lens rim', async () => {
  const { lampSpill, LAMP_SPILL_MAX } = await import('../sf/hero-mask-draft.mjs')
  const { MASK_ID } = await import('../sf/asset-masks.mjs')
  const W = 60, H = 40
  const build = (wedge) => {
    const rgba = new Uint8Array(W * H * 4), mask = new Uint8Array(W * H)
    const put = (x, y, v, cls) => { const t = y * W + x; rgba.set([v, v, v, 255], t * 4); mask[t] = cls }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(x, y, 235, MASK_ID.PAINT)
    // A lens on the left: a dark LAMP disc with a bright highlight, ringed by a dark rim two pixels wide.
    for (let y = 8; y < 28; y++) for (let x = 4; x < 24; x++) put(x, y, 40, MASK_ID.LAMP)
    for (let y = 14; y < 22; y++) for (let x = 10; x < 18; x++) put(x, y, 240, MASK_ID.LAMP)
    // A LAMP-labelled white wedge that touches the paint, as a trace polygon reaching over the hood does.
    if (wedge) for (let y = 8; y < 28; y++) for (let x = 34; x < 34 + (y - 8) + 1 && x < 58; x++) put(x, y, 238, MASK_ID.LAMP)
    return { W, H, rgba, mask }
  }
  const clean = lampSpill(build(false))
  assert.equal(clean.pixels, 0, 'a highlight enclosed by the lens rim is not a spill')
  assert.equal(clean.components, 0)
  const spilled = lampSpill(build(true))
  assert.ok(spilled.components === 1 && spilled.pixels > 0 && spilled.largest === spilled.pixels, 'the wedge counts as one spill')
  assert.ok(spilled.pixels > LAMP_SPILL_MAX && clean.pixels <= LAMP_SPILL_MAX, 'the limit separates them')
  // A thin white fringe where a lens meets paint (the light bar and anti-aliased edges) stays under the limit.
  const fringe = build(false)
  for (let x = 30; x < 50; x++) for (let y = 10; y < 13; y++) { const t = y * W + x; fringe.mask[t] = MASK_ID.LAMP }
  assert.ok(lampSpill(fringe).pixels <= LAMP_SPILL_MAX, 'a 3 px bar is not a spill')
})

test('side protrusions read a blade mirror as too thin and a housing as a housing (#584 pious)', async () => {
  const { MIN_PROTRUSION_RATIO, sideProtrusions } = await import('../sf/source-fair.mjs')
  // A body 40 long, 20 tall, 20 wide (z 0..20), and a mirror out of each side above the belt (y 12): 4 cells out,
  // 3 along x, `thick` cells tall.
  const car = (thick) => {
    const p = []
    for (let x = 0; x <= 40; x += 1) for (let y = 0; y <= 20; y += 1) p.push([x, y, 0], [x, y, 20])
    for (const [z0, dir] of [[0, -1], [20, 1]]) for (let x = 20; x <= 23; x += 0.5) for (let d = 0.5; d <= 4; d += 0.5) for (const dy of [0, thick]) p.push([x, 13 + dy, z0 + dir * d])
    return Float32Array.from(p.flat())
  }
  const blade = sideProtrusions(car(0.8), [41, 21, 20]), housing = sideProtrusions(car(2.8), [41, 21, 20])
  for (const side of ['near', 'far']) {
    assert.ok(blade[side].ratio < MIN_PROTRUSION_RATIO, `a 0.8-cell blade 4 out: ${blade[side].ratio}`)
    assert.ok(housing[side].ratio > MIN_PROTRUSION_RATIO, `a 2.8-cell housing 4 out: ${housing[side].ratio}`)
  }
  const { thinProtrusions } = await import('../sf/source-fair.mjs')
  assert.equal(thinProtrusions(blade).length, 2, 'the blade mirrors are caught on both sides')
  assert.equal(thinProtrusions(housing).length, 0, 'the housings pass')
  // The patrol's door shoulder (#1002): the 45% height cut slices a sloped shoulder, leaving a sliver 3 cells long and 0.3 cell tall, 1.04 cells
  // out (the check measured ratio 0.18 and stopped the car). Not a mirror: reach under MIN_PROTRUSION_REACH is not judged.
  const shoulder = (() => {
    const p = []
    for (let x = 0; x <= 40; x += 1) for (let y = 0; y <= 20; y += 1) p.push([x, y, 0], [x, y, 20])
    for (let x = 20; x <= 23; x += 0.5) for (const [z, dir] of [[0, -1], [20, 1]]) p.push([x, 12.6, z + dir * 1.04], [x, 12.9, z + dir * 1.04])
    return Float32Array.from(p.flat())
  })()
  const sh = sideProtrusions(shoulder, [41, 21, 20])
  assert.ok(sh.near.reach < 2 && sh.near.ratio < MIN_PROTRUSION_RATIO, `the shoulder reads thin and short: ${JSON.stringify(sh.near)}`)
  assert.equal(thinProtrusions(sh).length, 0, 'a shoulder under 2 cells out is not a blade')
  const bare = sideProtrusions(Float32Array.from([0, 5, 0, 10, 5, 20, 5, 18, 10]), [11, 21, 21])
  assert.deepEqual(bare, { near: null, far: null }, 'nothing sticking out')
})

test('sillEdge reads a stepped, flecked rocker edge as ragged and a straight one as clean (#584 rocker)', async () => {
  const { sillEdge } = await import('../sf/sill-edge.mjs')
  const W = 400, H = 200
  const frame = (ragged) => {
    const data = new Uint8Array(W * H * 4)
    for (let x = 0; x < W; x++) {
      // wheels at both ends: paint stops high there
      const arch = x < 60 || x >= 340
      const step = ragged && Math.floor(x / 9) % 2 ? 4 : 0
      const bottom = arch ? 110 : 150 - step
      for (let y = 0; y < H; y++) {
        const fleck = ragged && !arch && x % 7 === 0 && y === bottom + 6
        const v = (y >= 60 && y <= bottom) || fleck ? 230 : 15
        data.set([v, v, v, 255], (y * W + x) * 4)
      }
    }
    return { width: W, height: H, data }
  }
  const clean = sillEdge(frame(false)), rough = sillEdge(frame(true))
  assert.equal(clean.ragged, false, JSON.stringify(clean))
  assert.equal(rough.ragged, true, JSON.stringify(rough))
  assert.ok(rough.travel > 12 && rough.flecks > 0.1, JSON.stringify(rough))
})

test('lamp spill allowances need a reason and apply to their own view only (#584 pious lens)', async () => {
  const { lampSpillLimit, LAMP_SPILL_MAX } = await import('../sf/hero-mask-draft.mjs')
  const trace = { lampSpill: { top: { max: 560, why: 'the lens body is painted white from above' } } }
  assert.equal(lampSpillLimit(trace, 'top'), 560)
  assert.equal(lampSpillLimit(trace, 'front'), LAMP_SPILL_MAX)
  assert.equal(lampSpillLimit({}, 'top'), LAMP_SPILL_MAX)
  assert.throws(() => lampSpillLimit({ lampSpill: { top: { max: 560 } } }, 'top'), /needs a max and a why/)
})

test('a hero without a cockpit pack gets a fitted cabin, and the through-glass gate fails an empty one (#1214)', async () => {
  const { buildHeroInterior } = await import('../sf/hero-interior.mjs')
  const { cabinFill, cabinFillHolds, placed } = await import('../sf/gates/cabin-fill.mjs')
  const { decodeHms } = await import('../sf/gates/hms-read.mjs')
  const { GLASS, PLASTER } = await import('../sf/cabin-kinds.mjs')
  // A box car in fine cells (2.5 cm): a lower body 4.2 m long to 0.9 m up, a glasshouse over its middle to 1.3 m with
  // a windscreen, side windows and a rear window, one cell of skin all round.
  const [W, H, D] = [176, 56, 76], kinds = new Uint16Array(W * H * D)
  const lower = (x, y, z) => x >= 4 && x < 172 && y >= 8 && y < 36 && z >= 4 && z < 72
  const upper = (x, y, z) => x >= 50 && x < 131 && y >= 8 && y < 53 && z >= 4 && z < 72
  const solid = (x, y, z) => lower(x, y, z) || upper(x, y, z)
  for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
    if (!solid(x, y, z)) continue
    const edge = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([a, b, c]) => !solid(x + a, y + b, z + c))
    if (!edge) continue
    const pane = y >= 37 && y < 51 && ((x >= 54 && x < 127 && (z === 4 || z === 71)) || ((x === 50 || x === 130) && z > 7 && z < 68))
    kinds[x + W * (z + D * y)] = pane ? GLASS : PLASTER | (14 << 8)
  }
  // The exterior as the gate reads a bake: each skin cell's open faces as two triangles, panes as glass (layer 1).
  const positions = [], indices = [], triLayer = []
  for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
    const k = kinds[x + W * (z + D * y)]
    if (!k) continue
    for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const nx = x + a, ny = y + b, nz = z + c
      if (nx >= 0 && ny >= 0 && nz >= 0 && nx < W && ny < H && nz < D && kinds[nx + W * (nz + D * ny)]) continue
      const ax = [a, b, c].findIndex((v) => v !== 0), [u, v] = [0, 1, 2].filter((i) => i !== ax), o = [x, y, z]
      if ([a, b, c][ax] > 0) o[ax] += 1
      const corner = (du, dv) => { const p = [...o]; p[u] += du; p[v] += dv; return p }
      const base = positions.length / 3
      positions.push(...corner(0, 0), ...corner(1, 0), ...corner(1, 1), ...corner(0, 1))
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
      triLayer.push(...((k & 15) === GLASS ? [1, 1] : [0, 0]))
    }
  }
  const exterior = { positions: Float32Array.from(positions), indices: Uint32Array.from(indices), triLayer: Uint8Array.from(triLayer), triangles: triLayer.length }

  // Eye 1.15 m up, 2.6 m along on the low side; the seats under it and beside it, and one behind, as records keep them.
  const eye = [26, 11.5, 7.5], seats = [[26, 7.5, 7.5], [26, 7.5, 11.5], [19.5, 7.5, 9.5]]
  const empty = cabinFill(exterior, [], { eye, seats })
  assert.equal(cabinFillHolds(empty).ok, false, `an empty shell fails: ${JSON.stringify(empty)}`)
  assert.equal(empty.share, 0)

  const built = buildHeroInterior('saloon', { mesh: { positions: exterior.positions, indices: exterior.indices, labels: exterior.triLayer }, size: [W, H, D], eye, seats })
  assert.ok(built && built.sub.slot === 'cockpit' && built.sub.visibility === 'cabin', 'a cockpit sub drawn with the cabin')
  assert.equal(built.stats.layout, 'bench')
  assert.ok(built.stats.triangles > 1000 && built.stats.triangles < 6000, `triangles ${built.stats.triangles}`)
  const cabin = decodeHms(built.sub.bytes)
  assert.deepEqual(new Set(cabin.part), new Set([HERO_PART_ID.COCKPIT, HERO_PART_ID.DOOR_FL, HERO_PART_ID.DOOR_FR]))
  for (const [i, part] of cabin.triPart.entries()) {
    for (const v of cabin.indices.subarray(i * 3, i * 3 + 3)) {
      assert.equal(cabin.part[v], part, 'no triangle stretches across a hinge')
      if (part !== HERO_PART_ID.COCKPIT) assert.equal(cabin.positions[v * 3 + 2] < D / 2, part === HERO_PART_ID.DOOR_FL)
    }
  }
  assert.ok(cabin.flags.every((f) => f === (HERO_FLAG_DOUBLE_SIDED | HERO_FLAG_ALBEDO_ATLAS)), 'double-sided, coloured from its atlas')
  // Nothing pokes out: every cabin vertex lies in the box's cabin air, inside the skin.
  for (let v = 0; v < cabin.positions.length / 3; v++) {
    const [x, y, z] = [0, 1, 2].map((a) => cabin.positions[v * 3 + a])
    assert.ok(x > 5 && x < 171 && y > 9 && y < 52 && z > 5 && z < 71, `vertex ${v} at ${x},${y},${z} is outside the cabin`)
    assert.ok(!(y > 36.5 && (x < 51 || x > 130)), `vertex ${v} at ${x},${y},${z} is over the hood or the boot`)
  }
  const full = cabinFill(exterior, [cabin], { eye, seats })
  assert.equal(cabinFillHolds(full).ok, true, `a fitted cabin passes: ${JSON.stringify(full)}`)
  // The same cabin with its seats taken out (atlas cells 0-2: seat, bolster, base) lines the shell but fails the seats.
  const keep = []
  for (let t = 0; t < cabin.triangles; t++) {
    const a = cabin.indices[t * 3], slot = Math.floor(cabin.uvs[a * 2 + 1] * 8) * 8 + Math.floor(cabin.uvs[a * 2] * 8)
    if (slot > 2) keep.push(cabin.indices[t * 3], cabin.indices[t * 3 + 1], cabin.indices[t * 3 + 2])
  }
  const seatless = cabinFill(exterior, [{ ...cabin, indices: Uint16Array.from(keep), triangles: keep.length / 3 }], { eye, seats })
  assert.ok(seatless.share >= 0.8, `without seats the shell still reads lined: ${JSON.stringify(seatless)}`)
  assert.equal(cabinFillHolds(seatless).ok, false, `but no seats fail: ${JSON.stringify(seatless)}`)
  // Every seat is judged on its own: the front seats kept and the rear bench's seat taken out (seat cells behind
  // 23 body cells) fails, though the lines at all three seats together still meet a seat over half the time.
  assert.ok(full.seatsEach.length === 3 && full.seatsEach.every((e) => e.share >= 0.5), `every seat is met: ${JSON.stringify(full.seatsEach)}`)
  const frontOnly = []
  for (let t = 0; t < cabin.triangles; t++) {
    const a = cabin.indices[t * 3], slot = Math.floor(cabin.uvs[a * 2 + 1] * 8) * 8 + Math.floor(cabin.uvs[a * 2] * 8)
    if (slot > 2 || cabin.positions[a * 3] > 23 * 4) frontOnly.push(cabin.indices[t * 3], cabin.indices[t * 3 + 1], cabin.indices[t * 3 + 2])
  }
  const rearless = cabinFill(exterior, [{ ...cabin, indices: Uint16Array.from(frontOnly), triangles: frontOnly.length / 3 }], { eye, seats })
  const pooled = rearless.seatsEach.reduce((n, e) => n + e.seen, 0) / rearless.seatLines
  assert.ok(pooled >= 0.5 && rearless.seats < 0.5, `the rear seat fails alone (pooled ${pooled}): ${JSON.stringify(rearless.seatsEach)}`)
  assert.equal(cabinFillHolds(rearless).ok, false)
  // The measure is the glass's area, not its triangles: every pane triangle split in four reads the same.
  const pos = [...exterior.positions], idx = [], lay = []
  for (let t = 0; t < exterior.triangles; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => exterior.indices[t * 3 + k])
    if (exterior.triLayer[t] !== 1) { idx.push(a, b, c); lay.push(exterior.triLayer[t]); continue }
    const mid = (u, v) => { pos.push(...[0, 1, 2].map((k) => (pos[u * 3 + k] + pos[v * 3 + k]) / 2)); return pos.length / 3 - 1 }
    const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a)
    idx.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca); lay.push(1, 1, 1, 1)
  }
  const finer = cabinFill({ positions: Float32Array.from(pos), indices: Uint32Array.from(idx), triLayer: Uint8Array.from(lay), triangles: lay.length }, [cabin], { eye, seats })
  assert.ok(Math.abs(finer.share - full.share) < 0.01 && Math.abs(finer.worst - full.worst) < 0.02 && Math.abs(finer.area - full.area) < 0.02 * full.area,
    `finer glass, same measure: ${finer.share}/${finer.worst}/${finer.area} against ${full.share}/${full.worst}/${full.area}`)
  // A cockpit the page draws 10 m away (its sub-mesh transform) is measured there: the car reads empty.
  const away = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 400, 0, 0, 1]
  assert.equal(cabinFillHolds(cabinFill(exterior, [placed(cabin, away)], { eye, seats })).ok, false, 'a cockpit moved out of the car fails')
  assert.equal(placed(cabin, undefined), cabin, 'no transform, the mesh as baked')
  const halved = placed(cabin, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2])
  assert.equal(halved.positions[0], cabin.positions[0] / 2, 'the homogeneous w divides')
  assert.throws(() => placed(cabin, [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1]), /w = -1/, 'a vertex at w <= 0 has no place')
  const t0 = performance.now()
  cabinFill(exterior, [placed(cabin, [100, 0, 0, 0, 0, 100, 0, 0, 0, 0, 100, 0, 0, 0, 0, 1])], { eye, seats })
  const took = performance.now() - t0
  assert.ok(took < 5000, 'a cockpit scaled 100x is skipped where it leaves the grid')
  // One huge triangle crossing the grid is clipped to it: it marks the cells it crosses there, and only those.
  const { rasterize } = await import('../sf/gates/cabin-fill.mjs')
  const small = { W: 40, H: 40, D: 40, lo: [0, 0, 0], cells: new Uint8Array(40 ** 3) }
  const t1 = performance.now()
  rasterize(small, { positions: Float32Array.from([-4000, 20.5, -4000, 4000, 20.5, -4000, 0, 20.5, 8000]), indices: [0, 1, 2], triangles: 1 }, () => 1)
  assert.ok(performance.now() - t1 < 1000, 'a huge crossing triangle samples only its part in the grid')
  assert.equal(small.cells.reduce((n, v) => n + v, 0), 40 * 40, 'it fills the one layer it crosses, whole')
  const fallback = buildHeroInterior('no-such-car', { mesh: { positions: exterior.positions, indices: exterior.indices, labels: exterior.triLayer }, size: [W, H, D], eye, seats })
  assert.ok(fallback && fallback.sub.slot === 'cockpit', 'unknown id falls back to the saloon cabin look')
  const none = buildHeroInterior('no-such-car', { mesh: { positions: exterior.positions, indices: exterior.indices, labels: exterior.triLayer }, size: [W, H, D], eye, seats, look: null })
  assert.equal(none === null, true, 'no cabin look, no cabin')
})
