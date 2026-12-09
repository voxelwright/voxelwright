// The workbench's multi-part source view (#961): a generated car's GLB and manifest become an HSK1 pack whose parts
// round-trip (names, triangles, which textures each uses), whose manifest wheels stand in their arch openings measured
// from the pack's own vertices, and which draws nothing until its switch is on. No GPU.
//
//   node test/husk-pack.mjs     a synthetic car always; real packs in <workbench dir>/husk/*.bin when present
//                               (`VW_WORKBENCH_DIR`, else <tmpdir>/vw-workbench)

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { decodeHuskPack, huskArchFit, packHusk, readGlbParts } from '../sf/husk-pack.mjs'

const ok = (name) => console.log(`  ok   ${name}`)
const here = new URL('..', import.meta.url).pathname

/** What a person would point at, in cm: off the opening's centre, cutting the arch, sunk or floating. */
const LIMITS = Object.freeze({ dx: 3, dy: 3, clearance: 0, bottom: 3 })
const archFaults = (fits, wheels) => fits.flatMap((f, i) => {
  const name = wheels[i].name
  if (!f.found) return [`${name}: no arch opening found`]
  return [
    ...(Math.abs(f.dx) > LIMITS.dx ? [`${name}: ${f.dx} cm off the opening's centre along`] : []),
    ...(Math.abs(f.dy) > LIMITS.dy ? [`${name}: ${f.dy} cm off the opening's centre up`] : []),
    ...(f.clearance < LIMITS.clearance ? [`${name}: cuts the arch by ${-f.clearance} cm`] : []),
    ...(Math.abs(f.bottom) > LIMITS.bottom ? [`${name}: bottom ${f.bottom} cm from the floor`] : []),
  ]
})
/** The pack's parts against the GLB's nodes: every node a part, the same triangles, the textures its kind needs. */
const partFaults = (nodes, pack) => {
  const out = [], byName = new Map(pack.parts.map((p) => [p.name, p]))
  for (const n of nodes) {
    const p = byName.get(n.name)
    if (!p) { out.push(`${n.name}: dropped`); continue }
    if (p.triangles !== n.indices.length / 3) out.push(`${n.name}: ${p.triangles} triangles, the GLB has ${n.indices.length / 3}`)
    if (Boolean(p.colour) !== Boolean(n.basePng)) out.push(`${n.name}: colour map ${p.colour ? 'added' : 'lost'}`)
    if (Boolean(p.normal) !== Boolean(n.normalPng)) out.push(`${n.name}: normal map ${p.normal ? 'added' : 'lost'}`)
    if (p.colourBytes && n.basePng && Buffer.compare(Buffer.from(p.colourBytes), Buffer.from(n.basePng)) !== 0) out.push(`${n.name}: colour bytes differ`)
    if (p.vertex.length !== p.vertexCount * 9 || p.index.length !== p.indexCount) out.push(`${n.name}: sections do not match the header`)
  }
  for (const p of pack.parts) if (!nodes.some((n) => n.name === p.name)) out.push(`${p.name}: not in the GLB`)
  return out
}

// ── A synthetic car ──
const png = (w, h, rgba) => {
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8)
    b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length)
    return b
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(rgba).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}
function glb(nodes) {
  const bin = [], views = [], accessors = [], meshes = [], materials = [], images = [], textures = []
  let at = 0
  const put = (bytes) => { const pad = (4 - (bytes.byteLength % 4)) % 4; views.push({ buffer: 0, byteOffset: at, byteLength: bytes.byteLength }); bin.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), Buffer.alloc(pad)); at += bytes.byteLength + pad; return views.length - 1 }
  const acc = (arr, type, componentType) => { accessors.push({ bufferView: put(arr), componentType, count: arr.length / ({ VEC3: 3, VEC2: 2, SCALAR: 1 })[type], type }); return accessors.length - 1 }
  const tex = (bytes) => { images.push({ bufferView: put(bytes), mimeType: 'image/png' }); textures.push({ source: images.length - 1 }); return { index: textures.length - 1 } }
  for (const n of nodes) {
    const attributes = { POSITION: acc(n.positions, 'VEC3', 5126), NORMAL: acc(n.normals, 'VEC3', 5126) }
    if (n.uvs) attributes.TEXCOORD_0 = acc(n.uvs, 'VEC2', 5126)
    const material = { pbrMetallicRoughness: { baseColorFactor: n.tint ?? [1, 1, 1, 1], roughnessFactor: 0.5 }, ...(n.tint ? { alphaMode: 'BLEND' } : {}) }
    if (n.basePng) material.pbrMetallicRoughness.baseColorTexture = tex(n.basePng)
    if (n.normalPng) material.normalTexture = tex(n.normalPng)
    materials.push(material)
    meshes.push({ name: n.name, primitives: [{ attributes, indices: acc(n.indices, 'SCALAR', 5125), material: materials.length - 1 }] })
  }
  const json = { asset: { version: '2.0' }, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes: nodes.map((n, i) => ({ name: n.name, mesh: i })), meshes, materials, images, textures, accessors, bufferViews: views, buffers: [{ byteLength: at }] }
  let js = Buffer.from(JSON.stringify(json)); js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)])
  const body = Buffer.concat(bin), head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + js.length + 8 + body.length, 8)
  const ch = (len, type) => { const b = Buffer.alloc(8); b.writeUInt32LE(len, 0); b.writeUInt32LE(type, 4); return b }
  return Buffer.concat([head, ch(js.length, 0x4e4f534a), js, ch(body.length, 0x004e4942), body])
}
const mesh = (name, verts, extra = {}) => {
  const n = verts.length / 3
  const indices = new Uint32Array(Math.floor(n / 3) * 3).map((_, i) => i)
  const normals = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) normals[i * 3 + 2] = verts[i * 3 + 2] < 0 ? -1 : 1
  return { name, positions: Float32Array.from(verts), normals, indices, ...extra }
}
// Metres, x forward, y up from the body's lowest point, z right. Body sides at |z| 0.92 m with half-round openings of
// radius 0.40 m round hubs 0.19 m up, 1.35 m either side of the middle; wheels of 0.37 m (their tyres stand on y -0.18).
const LIP = 0.92, ARCH = 0.40, HUB = 0.19, AXLE = 1.35, TYRE = 0.37
function syntheticCar() {
  const side = []
  for (let x = -2.3; x <= 2.3 + 1e-9; x += 0.02) for (let y = 0; y <= 1.0 + 1e-9; y += 0.02) {
    const open = [-AXLE, AXLE].some((ax) => Math.hypot(x - ax, y - HUB) < ARCH || (Math.abs(x - ax) < ARCH && y < HUB))
    if (open) continue
    for (const z of [-LIP, -LIP + 0.03, LIP - 0.03, LIP]) side.push(x, y, z)
  }
  const uvsOf = (n) => new Float32Array(n * 2).map((_, i) => (i % 7) / 7)
  const outside = mesh('outside', side, { uvs: uvsOf(side.length / 3), basePng: png(4, 4, [200, 200, 200, 255]), normalPng: png(4, 4, [128, 128, 255, 255]) })
  const cabinVerts = [-0.5, 0.4, -0.5, 0.5, 0.4, -0.5, 0.5, 0.9, -0.5, -0.5, 0.4, 0.5, 0.5, 0.4, 0.5, 0.5, 0.9, 0.5]
  const cabin = mesh('cabin', cabinVerts, { uvs: uvsOf(6), basePng: png(2, 2, [90, 60, 40, 255]) })
  const pane = (name, z) => mesh(name, [-0.6, 0.6, z, 0.6, 0.6, z, 0.6, 0.95, z, -0.6, 0.6, z, 0.6, 0.95, z, -0.6, 0.95, z], { tint: [0.02, 0.025, 0.03, 0.75] })
  const nodes = [outside, cabin, pane('pane_left_front_door', -0.85), pane('pane_right_front_door', 0.85)]
  const wheel = (x, side) => ({
    arch_centre_mm: [x * 1000, HUB * 1000], arch_radius_mm: ARCH * 1000, lip_plane_outboard_mm: LIP * 1000,
    radius_mm: { default: TYRE * 1000 }, width_mm: { default: 230 }, default_centre_y_mm: HUB * 1000,
    default_outer_face_outboard_mm: LIP * 1000 - 15, side,
  })
  const manifest = { car_length_mm: 4600, wheels: { wheels: { front_left: wheel(AXLE, -1), front_right: wheel(AXLE, 1), rear_left: wheel(-AXLE, -1), rear_right: wheel(-AXLE, 1) } } }
  return { nodes, manifest }
}

{
  const { nodes, manifest } = syntheticCar()
  const read = readGlbParts(glb(nodes))
  assert.deepEqual(read.map((p) => p.name), nodes.map((n) => n.name), 'the GLB reader keeps every node')
  const pack = decodeHuskPack(packHusk(read, manifest))
  assert.deepEqual(partFaults(read, pack), [])
  assert.deepEqual(pack.parts.map((p) => p.kind), ['paint', 'cabin', 'glass', 'glass'])
  assert.ok(pack.parts[0].frameData && pack.parts[0].frameData.length === pack.parts[0].vertexCount * 9, 'the normal-mapped part carries tangent frames')
  assert.deepEqual(pack.parts[2].tint, [0.02, 0.025, 0.03, 0.75], 'glass keeps its tint')
  const kinds = pack.parts.map((p) => new Set(Array.from(p.vertex.filter((_, i) => i % 9 === 8))))
  assert.deepEqual(kinds.map((s) => [...s]), [[0], [2], [3], [3]], 'the vertex ninth float is the part kind')
  ok(`synthetic car: ${pack.parts.length} parts round-trip (names, triangles, colour/normal maps, tint, kinds)`)

  const fits = huskArchFit(pack.parts[0].vertex, pack.header.wheels)
  assert.deepEqual(archFaults(fits, pack.header.wheels), [], JSON.stringify(fits))
  ok(`synthetic car: every wheel in its arch (${fits.map((f) => `dx ${f.dx} dy ${f.dy} gap ${f.clearance} floor ${f.bottom}`).join('; ')} cm)`)

  // It must fail when a part is dropped or a wheel leaves its arch.
  const dropped = decodeHuskPack(packHusk(read.filter((p) => p.name !== 'cabin'), manifest))
  assert.deepEqual(partFaults(read, dropped), ['cabin: dropped'])
  const moved = structuredClone(manifest)
  moved.wheels.wheels.rear_left.arch_centre_mm[0] += 150
  const movedPack = decodeHuskPack(packHusk(read, moved))
  const movedFaults = archFaults(huskArchFit(movedPack.parts[0].vertex, movedPack.header.wheels), movedPack.header.wheels)
  assert.ok(movedFaults.some((f) => f.startsWith('rear_left')), `a wheel 15 cm out of its arch fails: ${movedFaults}`)
  const big = structuredClone(manifest)
  big.wheels.wheels.front_right.radius_mm.default = 430
  const bigPack = decodeHuskPack(packHusk(read, big))
  assert.ok(archFaults(huskArchFit(bigPack.parts[0].vertex, bigPack.header.wheels), bigPack.header.wheels).some((f) => /front_right: cuts/.test(f)), 'an oversized tyre cuts the arch')
  assert.throws(() => packHusk([...read, { ...read[1], name: 'spoiler' }], manifest), /not outside, cabin or pane_/, 'an unknown node name is refused, not guessed')
  ok('a dropped part, a wheel moved 15 cm, an oversized tyre and an unknown node all fail')

  // A car whose manifest has its front at -x is turned to face +x: the wheels and the body turn together.
  const turned = structuredClone(manifest)
  for (const w of Object.values(turned.wheels.wheels)) w.arch_centre_mm[0] = -w.arch_centre_mm[0]
  const tp = decodeHuskPack(packHusk(read, turned))
  assert.equal(tp.header.turned, true)
  assert.ok(tp.header.wheels.filter((w) => w.axle === 'front').every((w) => w.centre[0] > 0), 'front wheels face +x')
  assert.deepEqual(archFaults(huskArchFit(tp.parts[0].vertex, tp.header.wheels), tp.header.wheels), [])
  ok('a car facing -x is turned to +x with its wheels still in their arches')
}

// ── Off by default: no import, no draw ──
{
  const boot = readFileSync(join(here, 'page/main/stage-boot.ts'), 'utf8')
  const overlays = readFileSync(join(here, 'page/main/frame-overlays.ts'), 'utf8')
  const imports = [...boot.matchAll(/import\(huskMod\)/g)]
  assert.equal(imports.length, 1, 'stage-boot imports the husk view in one place')
  assert.match(boot, /const ensureHusk = \(\) => husk \?\?= \(import\(huskMod\)/, 'the import is lazy, behind ensureHusk')
  assert.match(boot, /if \(huskWanted && setHuskDisplay\) await setHuskDisplay\(true, huskParam\)/, 'the page shows the husk only when ?husk= asks')
  assert.equal([...boot.matchAll(/ensureHusk\(\)/g)].length, 1, 'only turning the switch on creates the view')
  const staticLines = boot.split('\n').filter((l) => l.includes("from '../husk-view.ts'"))
  assert.deepEqual(staticLines, ["import type { HuskView } from '../husk-view.ts'"], 'only a type import of the husk view at the top')
  // The overlay pass reaches the view only through the one source-display slot, and its glass only when it draws.
  assert.match(overlays, /if \(drawSource && sourceDisplay\) sourceDisplay\.recordGlass\?\.\(pass\)/)
  assert.match(overlays, /if \(rSource && sourceDisplay\) sourceDisplay\.recordGlass\?\.\(rpass\)/)
  // The street's generated car (#961, page/husk-street.ts, test/husk-car.mjs) has its own slot; the workbench view none.
  assert.doesNotMatch(overlays, /husk-view|HuskView/, 'the overlay pass knows no husk view of its own')
  const view = readFileSync(join(here, 'page/husk-view.ts'), 'utf8')
  assert.match(view, /function prepare\(input: SourceDisplayInput\): boolean \{\n\s+if \(!displayOn \|\| !loaded\) return false/, 'prepare draws nothing while the switch is off')
  assert.match(view, /record\(pass\) \{\n\s+if \(!active\) return/, 'record draws nothing without a prepared frame')
  ok('off by default: the husk view is imported only by the switch, and adds no draw until it is on')
}

// ── Real packs (local only) ──
{
  const dir = join(process.env.VW_WORKBENCH_DIR || join(tmpdir(), 'vw-workbench'), 'husk')
  const packs = existsSync(dir) ? readdirSync(dir).filter((f) => /^[a-z0-9_-]+\.bin$/i.test(f)) : []
  if (packs.length === 0) console.log(`  skip real packs (none in ${dir}: node sf/husk-pack.mjs <car.glb> <car.json> ${dir}/<name>.bin)`)
  for (const file of packs.sort()) {
    const pack = decodeHuskPack(readFileSync(join(dir, file)))
    const kinds = pack.parts.map((p) => p.kind)
    assert.ok(kinds.includes('paint') && kinds.includes('cabin'), `${file}: outside and cabin`)
    for (const p of pack.parts) {
      assert.equal(p.index.length, p.triangles * 3, `${file} ${p.name}: triangles`)
      if (p.kind !== 'glass') assert.ok(p.colourBytes?.length, `${file} ${p.name}: colour map`)
    }
    const fits = huskArchFit(pack.parts.find((p) => p.kind === 'paint').vertex, pack.header.wheels)
    assert.deepEqual(archFaults(fits, pack.header.wheels), [], `${file}: ${JSON.stringify(fits)}`)
    ok(`${file}: ${pack.parts.length} parts (${pack.parts.filter((p) => p.kind === 'glass').length} panes); ${pack.header.wheels.map((w, i) => `${w.name} dx ${fits[i].dx} dy ${fits[i].dy} gap ${fits[i].clearance} floor ${fits[i].bottom}`).join('; ')} (cm)`)
  }
}
