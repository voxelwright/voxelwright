// The workbench's multi-part source view (#961): a generated car's GLB and manifest become an HSK1 pack whose parts
// round-trip (names, triangles, which textures each uses), whose manifest wheels stand in their arch openings measured
// from the pack's own vertices, and which draws nothing until its switch is on. No GPU.
//
// Normal maps (#976): a 16-bit normal map's gentle gradient survives pack and decode within 0.05 degrees (an 8-bit one
// does not), and the octahedral codec, its row deltas and the 16-bit PNG reader round-trip.
//
//   node test/husk-pack.mjs     a synthetic car always; real packs in <workbench dir>/husk/*.bin when present
//                               (`VW_WORKBENCH_DIR`, else <tmpdir>/vw-workbench)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { furnish, leather } from '../sf/interior-kit.mjs'
import { addFactoryCar, factoryAssets, checkEntry } from '../sf/factory-car.mjs'
import { decodeCoarseRuns, encodeCoarseRuns } from '../sf/coarse-core.mjs'
import { inspectHuskPackFile } from '../sf/husk-read.mjs'
import { bindParts, bindLevelPart, transferLabels, triangleGeometry } from '../sf/husk-bindings.mjs'
import { buildLevels, HUSK_LAMP_MAX_TRIS, HUSK_MAGIC, HUSK_PHONE_MAX_BYTES, decodeHuskPack, downsampleNormals, huskArchFit, huskGpuBytes, isLampPart, lampCover, normalsFromPng, packHusk, packHuskPair, packNormals, pngDimensions, readGlbParts } from '../sf/husk-pack.mjs'
import { carryNormals } from '../sf/normal-carry.mjs'
import { settleTrim, turnedOver } from '../sf/trim-settle.mjs'
import { readContainer, writeContainer } from '../sf/oracle-diff.mjs'
import { readPng, readPng16, writePng } from '../sf/detail.mjs'
import { assertHoodJoints, bakedJoint } from './lib/hood-joint.mjs'
import { partEdgeFaults } from './lib/part-edges.mjs'
import { chartJumps, lostSwatches } from '../sf/husk-charts.mjs'
import { shadingDrift, wrongColour } from './lib/near-trim.mjs'
import { decodeNormalOctSection, encodeNormalOctSection, mipChainBytes, NORMAL_OCT_ENCODING, normalOctRows, octDecode, octFromStored, octQuantise } from '../page/normal-oct.ts'
import { huskDrawPlan, huskDriverDoor } from '../page/husk-view.ts'

const ok = (name) => console.log(`  ok   ${name}`)
const here = new URL('..', import.meta.url).pathname
/** The levels' budgets (triangles) as the spec has them, written here and not read from the builder: a pack is judged against this. */
const HUSK_LEVELS = [
  { level: 0, body: 60000, lamp: 1800, cabin: 8000, pane: 2000, glass: 8000, badge: 8000 }, { level: 1, body: 15000, lamp: 800, cabin: 2000, pane: 200, glass: 2000, badge: 2000 },
  { level: 2, body: 4000, lamp: 400, cabin: 0, pane: 40, glass: 400, badge: 0 }, { level: 3, body: 1200, lamp: 200, cabin: 0, pane: 12, glass: 120, badge: 0 },
  { level: 4, body: 300, lamp: 100, cabin: 0, pane: 0, glass: 0, badge: 0 },
]
const BUDGET_SLACK = 1.05
/** From this level the cabin is gone and no normal map is read. */
const HUSK_FLAT_FROM = 2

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

/**
 * A pack's levels against HUSK_LEVELS (#961): all five, in order, each part's counts matching its sections, every index
 * in range, each kind within its budget (paint `body`, cabin `cabin`, one pane `min(pane, glass / panes)`, all panes
 * `glass`, the brand's emblem `badge`; a budget of 0 means none), no cabin or tangent frame from level 2, the car's length kept within 3 % of level 0's,
 * and level 0's panes at most `pane` each. Works for a pack with no panes at all.
 */
const levelFaults = (pack) => {
  const out = []
  if (!pack.levels || pack.levels.length !== HUSK_LEVELS.length) return [`${pack.levels?.length ?? 0} levels, want ${HUSK_LEVELS.length}`]
  const length = (L) => {
    let lo = Infinity, hi = -Infinity
    for (const p of L.parts.filter((q) => q.kind === 'paint')) for (let i = 0; i < p.vertex.length; i += 9) { lo = Math.min(lo, p.vertex[i]); hi = Math.max(hi, p.vertex[i]) }
    return hi - lo
  }
  const len0 = length(pack.levels[0])
  for (const [li, b] of HUSK_LEVELS.entries()) {
    const L = pack.levels[li], tag = `L${b.level}`
    if (L.level !== b.level) out.push(`${tag}: out of order`)
    const sum = (kind) => L.parts.filter((p) => p.kind === kind).reduce((a, p) => a + p.triangles, 0)
    const bodyTris = L.parts.filter((p) => p.kind === 'paint' && !isLampPart(p.name)).reduce((a, p) => a + p.triangles, 0)
    const lamps = L.parts.filter((p) => p.kind === 'paint' && isLampPart(p.name))
    const panes = L.parts.filter((p) => p.kind === 'glass')
    const total = pack.levels[0].parts.filter((p) => p.kind === 'glass').length
    const perPane = total ? Math.min(b.pane, Math.floor(b.glass / total)) : 0
    if (!L.parts.some((p) => p.kind === 'paint')) out.push(`${tag}: no body`)
    if (bodyTris > b.body * BUDGET_SLACK) out.push(`${tag}: body ${bodyTris} > ${b.body}`)
    for (const p of lamps) if (p.triangles > b.lamp) out.push(`${tag}: ${p.name} ${p.triangles} > ${b.lamp}`)
    if (sum('cabin') > b.cabin * BUDGET_SLACK) out.push(`${tag}: cabin ${sum('cabin')} > ${b.cabin}`)
    if (sum('glass') > b.glass * BUDGET_SLACK) out.push(`${tag}: glass ${sum('glass')} > ${b.glass}`)
    if (sum('badge') > b.badge * BUDGET_SLACK) out.push(`${tag}: badge ${sum('badge')} > ${b.badge}`)
    for (const p of panes) if (p.triangles > Math.ceil(perPane * BUDGET_SLACK)) out.push(`${tag}: ${p.name} ${p.triangles} > ${perPane}`)
    if (b.level >= HUSK_FLAT_FROM) {
      if (L.parts.some((p) => p.kind === 'cabin')) out.push(`${tag}: cabin kept`)
      if (L.parts.some((p) => p.frameData)) out.push(`${tag}: tangent frames kept`)
    }
    for (const p of L.parts) {
      if (p.vertex.length !== p.vertexCount * 9 || p.index.length !== p.indexCount || p.indexCount !== p.triangles * 3) out.push(`${tag} ${p.name}: sections do not match the header`)
      if (p.index.length && p.index.some((v) => v >= p.vertexCount)) out.push(`${tag} ${p.name}: index out of range`)
      if (p.frameData && p.frameData.length !== p.vertexCount * 9) out.push(`${tag} ${p.name}: frame size`)
    }
    const len = length(L)
    if (Math.abs(len - len0) > 0.03 * len0) out.push(`${tag}: length ${len.toFixed(1)} vs ${len0.toFixed(1)} at L0`)
    // The page's plan for the level: every draw inside its range; flat levels have no blended glass and no normal map.
    const plan = huskDrawPlan(pack.header, b.level)
    if (plan.draws.some((d) => d.firstIndex + d.indexCount > plan.indices)) out.push(`${tag}: a draw runs past its indices`)
    if (b.level >= HUSK_FLAT_FROM && plan.draws.some((d) => d.glass || d.normal)) out.push(`${tag}: blended glass or a normal map on a flat level`)
    if (b.level < HUSK_FLAT_FROM && panes.length && !plan.draws.some((d) => d.glass)) out.push(`${tag}: panes but no glass draw`)
  }
  return out
}
/** A grid of w x h quads with shared vertices (an indexed mesh, as a GLB's is), `shape` mapping (u, v) to a point. */
const grid = (name, w, h, shape, extra = {}) => {
  const positions = new Float32Array((w + 1) * (h + 1) * 3), normals = new Float32Array((w + 1) * (h + 1) * 3), uvs = new Float32Array((w + 1) * (h + 1) * 2)
  for (let j = 0; j <= h; j++) for (let i = 0; i <= w; i++) {
    const k = j * (w + 1) + i, [x, y, z] = shape(i / w, j / h)
    positions.set([x, y, z], k * 3); uvs.set([i / w, j / h], k * 2)
    const [nx, ny, nz] = shape(i / w + 1e-3, j / h).map((v, c) => v - [x, y, z][c]), [mx, my, mz] = shape(i / w, j / h + 1e-3).map((v, c) => v - [x, y, z][c])
    const n = [ny * mz - nz * my, nz * mx - nx * mz, nx * my - ny * mx], l = Math.hypot(...n) || 1
    normals.set(n.map((v) => v / l), k * 3)
  }
  const indices = new Uint32Array(w * h * 6)
  for (let j = 0, t = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const a = j * (w + 1) + i, b = a + 1, c = a + w + 1, d = c + 1
    indices.set([a, b, d, a, d, c], t); t += 6
  }
  return { name, positions, normals, uvs, indices, ...extra }
}
/** A car as a real one is sized: an 80k-triangle body, a 12k cabin and panes of 40k, 20k and 10k triangles (the generated cars'). */
function bigCar({ panes }) {
  const { manifest } = syntheticCar()
  const tau = Math.PI * 2
  const body = grid('outside', 200, 200, (u, v) => [Math.cos(v * tau) * Math.sin(u * Math.PI) * 2.3, 0.5 + Math.cos(u * Math.PI) * 0.5, Math.sin(v * tau) * Math.sin(u * Math.PI) * 0.92], { basePng: png(4, 4, [200, 200, 200, 255]), normalPng: png(4, 4, [128, 128, 255, 255]) })
  const cabin = grid('cabin', 80, 75, (u, v) => [-0.5 + u, 0.4 + 0.5 * v, -0.5 + 0.1 * Math.sin(u * 3)], { basePng: png(2, 2, [90, 60, 40, 255]) })
  const tint = [0.02, 0.025, 0.03, 0.75]
  // Panes where a car has them: the windscreen facing forward, the rear glass back, the door glass on the left (-z).
  const pane = (name, n, shape) => grid(name, n, n, shape, { uvs: null, tint })
  const nodes = [body, cabin, ...(panes ? [
    pane('pane_windscreen', 141, (u, v) => [1.2 + 0.2 * v + 0.01 * Math.sin(u * 2), 0.95 - 0.2 * v, -0.6 + 1.2 * u]),
    pane('pane_rear', 100, (u, v) => [-1.2 - 0.2 * v, 0.95 - 0.2 * v, 0.6 - 1.2 * u]),
    pane('pane_left_front_door', 70, (u, v) => [-0.6 + 1.2 * u, 0.6 + 0.35 * v, -0.95 + 0.01 * Math.sin(u * 2)])] : [])]
  return { nodes, manifest }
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
/** An RGBA PNG whose texel (x, y) is `at(u, v)` at its middle. */
const patternPng = (w, h, at) => {
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8)
    b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length)
    return b
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(at((x + 0.5) / w, (y + 0.5) / h)).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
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
    const edged = (bytes, edges) => ({ ...tex(bytes), ...(edges ? { extras: { edges } } : {}) })
    if (n.maskPng) material.extras = { ...(material.extras ?? {}), maskTexture: edged(n.maskPng, n.maskEdges) }
    if (n.materialPng) material.extras = { ...(material.extras ?? {}), materialTexture: edged(n.materialPng, n.materialEdges) }
    materials.push(material)
    meshes.push({ name: n.name, primitives: [{ attributes, indices: acc(n.indices, 'SCALAR', 5125), material: materials.length - 1 }] })
  }
  const json = { asset: { version: '2.0' }, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes: nodes.map((n, i) => ({ name: n.name, mesh: i, ...(n.extras ? { extras: n.extras } : {}) })), meshes, materials, images, textures, accessors, bufferViews: views, buffers: [{ byteLength: at }] }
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

  // #1373: the brand's emblem is its own `badge` part, lit as paint (ninth float 0), with its own budget: the body's levels are the same
  // with it as without it, it is simplified within 2000 triangles at level 1 and gone from level 2.
  const g = 48, bv = [], bi = []
  for (let j = 0; j <= g; j++) for (let i = 0; i <= g; i++) bv.push(2.31, 0.55 + 0.12 * j / g, -0.06 + 0.12 * i / g)
  for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) { const a = j * (g + 1) + i; bi.push(a, a + g + 1, a + 1, a + 1, a + g + 1, a + g + 2) }
  const badge = { name: 'badge', positions: Float32Array.from(bv), normals: new Float32Array(bv.length).map((_, i) => (i % 3 === 0 ? 1 : 0)), indices: Uint32Array.from(bi),
    uvs: new Float32Array((bv.length / 3) * 2).map((_, i) => (i % 5) / 5), basePng: png(2, 2, [220, 220, 225, 255]) }
  const plain = decodeHuskPack(packHusk(readGlbParts(glb(nodes)), manifest))
  const branded = decodeHuskPack(packHusk(readGlbParts(glb([...nodes, badge])), manifest))
  const bp = branded.parts.find((p) => p.name === 'badge')
  assert.equal(bp?.kind, 'badge')
  assert.deepEqual([...new Set(Array.from(bp.vertex.filter((_, i) => i % 9 === 8)))], [0], 'the badge is lit as paint')
  assert.deepEqual(levelFaults(branded), [])
  const tri = (pk, kind, li) => pk.levels[li].parts.filter((p) => p.kind === kind).reduce((a, p) => a + p.triangles, 0)
  assert.deepEqual([0, 1, 2, 3, 4].map((li) => tri(branded, 'paint', li)), [0, 1, 2, 3, 4].map((li) => tri(plain, 'paint', li)), 'the body\'s levels do not change with a badge')
  const bt = [0, 1, 2, 3, 4].map((li) => tri(branded, 'badge', li))
  assert.ok(bt[0] === g * g * 2 && bt[1] > 0 && bt[1] <= 2000 * 1.05 && bt.slice(2).every((t) => t === 0), `badge triangles by level ${bt}`)
  ok(`a badge part: kind badge, lit as paint, its own budget (${bt.join(' / ')} triangles by level), the body's levels unchanged`)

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
  assert.throws(() => packHusk([...read, { ...read[1], name: 'spoiler' }], manifest), /not outside, lamp_\*, hardware_\*, badge, cabin or pane_/, 'an unknown node name is refused, not guessed')
  ok('a dropped part, a wheel moved 15 cm, an oversized tyre and an unknown node all fail')

  // Rear hardware node + exhaust flame anchors (#1970): `hardware_rear` packs as paint with its own materialTexture,
  // `header.exhaustTips` carries fine-cell flame anchors (turned when front is -x), `[]` on EVs, omitted on legacy manifests.
  const hwPart = {
    name: 'hardware_rear',
    positions: Float32Array.from([-2.2, 0.2, -0.5, -2.2, 0.2, 0.5, -2.2, 0.35, 0.5]),
    normals: Float32Array.from([-1, 0, 0, -1, 0, 0, -1, 0, 0]),
    indices: Uint32Array.from([0, 1, 2]),
    uvs: Float32Array.from([0.25, 0.25, 0.75, 0.25, 0.25, 0.75]),
    basePng: png(2, 2, [214, 218, 224, 255]),
    materialPng: png(2, 2, [0, 42, 255, 255]),
  }
  const hwManifest = { ...structuredClone(manifest), exhaust_tips: [{ centre_mm: [-2200, 120, -500] }, { centre_mm: [-2200, 120, 500] }] }
  const hwPack = decodeHuskPack(packHusk([...read, hwPart], hwManifest))
  const hwp = hwPack.parts.find((p) => p.name === 'hardware_rear')
  assert.equal(hwp?.kind, 'paint', 'hardware_rear packs as paint so it uses litShade + materialTexture across L0..L4')
  assert.ok(hwp?.material?.length > 0, 'hardware_rear preserves its linear materialTexture')
  assert.equal(hwPack.header.exhaustTips?.length, 2, 'header.exhaustTips records both flame anchors')
  assert.ok(hwPack.header.exhaustTips[0][0] < 0 && hwPack.header.exhaustTips[0][2] < 0 && hwPack.header.exhaustTips[1][2] > 0, 'exhaust tips stay at rear with symmetric left/right Z')
  const evPack = decodeHuskPack(packHusk(read, { ...structuredClone(manifest), exhaust_tips: [] }))
  assert.deepEqual(evPack.header.exhaustTips, [], 'EV manifest emits empty header.exhaustTips array (no heuristic fallback)')
  assert.equal(pack.header.exhaustTips, undefined, 'legacy manifest omits header.exhaustTips')
  ok('hardware_rear packs as paint with materialTexture and header.exhaustTips (combustion, EV empty, legacy omitted)')

  // A patrol car's light bar is marked as head and tail lamp at once. Its beams still start at the car's own lamps (#1972).
  const plate = (name, x, y, rgba) => ({ name, positions: Float32Array.from([x, y, -0.6, x, y, 0.6, x, y + 0.1, 0.6, x, y + 0.1, -0.6, x, y, -0.6, x, y + 0.1, -0.6]), normals: Float32Array.from(Array.from({ length: 18 }, (_, i) => (i % 3 === 0 ? 1 : 0))),
    indices: Uint32Array.from([0, 4, 5, 1, 2, 3]), uvs: new Float32Array(12).fill(0.5), basePng: png(2, 2, [200, 200, 200, 255]), maskPng: png(2, 2, rgba) })
  const ends = [plate('lamp_head', 2.3, 0.6, [0, 255, 0, 0]), plate('lamp_tail', -2.3, 0.7, [0, 0, 255, 0])]
  const own = decodeHuskPack(packHusk([...read, ...ends], manifest)).header.lamps
  const barred = decodeHuskPack(packHusk([...read, ...ends, plate('lamp_bar', 0, 1.05, [0, 255, 255, 0])], manifest)).header.lamps
  assert.ok(own.head.some((c) => c?.[0] > 80) && own.tail.some((c) => c?.[0] < -80), JSON.stringify(own))
  assert.deepEqual(barred, own, 'a light bar does not move the head and tail lamps')
  ok('a light bar on the roof leaves the head and tail lamps\' centres where they are')

  // A car whose manifest has its front at -x is turned to face +x: the wheels and the body turn together.
  const turned = structuredClone(manifest)
  for (const w of Object.values(turned.wheels.wheels)) w.arch_centre_mm[0] = -w.arch_centre_mm[0]
  const tp = decodeHuskPack(packHusk(read, turned))
  assert.equal(tp.header.turned, true)
  assert.ok(tp.header.wheels.filter((w) => w.axle === 'front').every((w) => w.centre[0] > 0), 'front wheels face +x')
  assert.deepEqual(archFaults(huskArchFit(tp.parts[0].vertex, tp.header.wheels), tp.header.wheels), [])
  const turnedHw = decodeHuskPack(packHusk(read, { ...structuredClone(turned), exhaust_tips: [{ centre_mm: [2200, 120, 500] }] }))
  assert.ok(turnedHw.header.exhaustTips[0][0] < 0 && turnedHw.header.exhaustTips[0][2] < 0, 'exhaust tips turn with a -x-facing car')
  ok('a car facing -x is turned to +x with its wheels still in their arches')
}

// ── Part edges as distance maps (#2004): the pack says which it carries, holds them, and an old pack still reads ──
{
  const { nodes, manifest } = syntheticCar()
  // One chart, 1024 texels: a pane and two lamps as discs, paint up to a straight line. `ramp` texels of edge; 0 is a hard mask.
  const car = (ramp, edges) => {
    const cover = (inside) => Math.round(255 * (ramp ? Math.min(1, Math.max(0, 0.5 + inside / ramp)) : inside > 0 ? 1 : 0))
    const disc = (u, v, x, y, r) => cover((r - Math.hypot(u - x, v - y)) * 1024)
    const skin = grid('outside', 40, 40, (u, v) => [-2.3 + 4.6 * u, v, -LIP], {
      basePng: png(4, 4, [200, 200, 200, 255]),
      maskPng: patternPng(1024, 1024, (u, v) => [disc(u, v, 0.5, 0.7, 0.15), disc(u, v, 0.9, 0.5, 0.05), disc(u, v, 0.1, 0.5, 0.05), 0]),
      materialPng: patternPng(1024, 1024, (u) => [cover((0.6 - u) * 1024), 90, 30, 200]), maskEdges: edges, materialEdges: edges })
    return readGlbParts(glb([skin, ...nodes.slice(1)]))
  }
  const cap = 25 * 1024 * 1024
  const { desktop, phone } = packHuskPair(car(5, 'distance'), manifest)
  const near = decodeHuskPack(desktop), far = decodeHuskPack(phone)
  assert.deepEqual(partEdgeFaults(near), [])
  assert.deepEqual(partEdgeFaults(far), [], 'a phone pack keeps its distance maps')
  assert.ok(desktop.byteLength <= cap && phone.byteLength <= cap, 'under the release cap')
  const side = (pack, key) => pngDimensions(pack.parts.find((p) => p.name === 'outside')[key]).width
  assert.deepEqual([side(near, 'maskBytes'), side(near, 'materialBytes'), side(far, 'maskBytes'), side(far, 'materialBytes')], [1024, 1024, 1024, 512], 'the paint distance map is halved for a phone, its mask is not')
  assert.ok(near.header.lamps.head && near.header.lamps.tail, 'the lamp centres come from the same outlines')
  assert.ok(huskDrawPlan(near.header, 0).draws.some((d) => d.edges), 'the page is told to draw them from the distance')
  // Today's maps: hard outlines and no flag. The pack reads as before, the page draws it as before, and this check fails it.
  const old = decodeHuskPack(packHusk(car(0), manifest))
  assert.ok(huskDrawPlan(old.header, 0).draws.every((d) => !d.edges), 'an old pack is drawn as it was')
  assert.ok(old.parts.find((p) => p.name === 'outside').maskBytes, 'an old pack still decodes')
  assert.ok(partEdgeFaults(old).some((f) => /does not say/.test(f)) && partEdgeFaults(old).some((f) => /head lamp edge steps/.test(f)), `hard masks fail: ${partEdgeFaults(old)}`)
  assert.ok(partEdgeFaults(decodeHuskPack(packHusk(car(0, 'distance'), manifest))).some((f) => /paint edge steps/.test(f)), 'a hard mask that calls itself a distance map fails')
  assert.throws(() => packHusk(car(5, 'distance').map((q) => ({ ...q, materialEdges: null })), manifest), /must both be distance maps/, 'one map without the other is refused')
  ok('part edges: distance maps pack with their flag under the cap (paint halved on a phone), an old pack reads as before, hard masks fail')
}

// ── Levels of detail (#961): every level within its budget, with panes and without ──
{
  for (const panes of [true, false]) {
    const { nodes, manifest } = bigCar({ panes })
    const read = readGlbParts(glb(nodes))
    const t0 = performance.now()
    const bytes = packHusk(read, manifest)
    const pack = decodeHuskPack(bytes)
    const ms = Math.round(performance.now() - t0)
    assert.deepEqual(levelFaults(pack), [], `${panes ? 'with' : 'without'} panes`)
    assert.equal(pack.header.version, 3)
    const l0 = pack.levels[0]
    assert.ok(l0.parts.find((p) => p.kind === 'paint').triangles > 40000, 'the body is still the dense one at level 0')
    if (panes) {
      assert.ok(read.find((p) => p.name === 'pane_windscreen').indices.length / 3 > 10000, 'the source windscreen is dense')
      assert.ok(pack.levels[1].parts.some((p) => p.kind === 'glass') && pack.levels[2].parts.some((p) => p.kind === 'glass'), 'the panes that are left stay on levels 1 and 2')
    } else {
      assert.ok(pack.levels.every((L) => L.parts.every((p) => p.kind !== 'glass')), 'no panes in, none out')
    }
    ok(`${panes ? 'a car with panes' : 'a car with no panes'}: ${pack.levels.map((L) => `L${L.level} ${L.triangles}`).join(', ')} triangles, packed in ${ms} ms (${(bytes.byteLength / 1e6).toFixed(1)} MB)`)
  }
  // It must fail on a pane over its budget, a level missing and a cabin kept low.
  const { nodes, manifest } = bigCar({ panes: true })
  const pack = decodeHuskPack(packHusk(readGlbParts(glb(nodes)), manifest))
  const fat = structuredClone({ ...pack, levels: pack.levels.map((L) => ({ ...L, parts: L.parts.map((p) => ({ ...p })) })) })
  fat.levels[0].parts.find((p) => p.name === 'pane_windscreen').triangles = 40000
  assert.ok(levelFaults(fat).some((f) => /L0: pane_windscreen/.test(f)), 'a 40k windscreen at level 0 fails')
  assert.ok(levelFaults({ ...pack, levels: pack.levels.slice(0, 4) }).length > 0, 'a missing level fails')
  // A version 1 pack (level 0 only) still reads.
  const { header, section } = readContainer(packHusk(readGlbParts(glb(nodes)), manifest).buffer, HUSK_MAGIC)
  const sections = {}
  for (const m of header.parts) {
    sections[`${m.name}.vertex`] = new Float32Array(section(`${m.name}.vertex`).slice().buffer)
    sections[`${m.name}.index`] = new Uint32Array(section(`${m.name}.index`).slice().buffer)
    if (m.frame) sections[`${m.name}.frame`] = new Float32Array(section(`${m.name}.frame`).slice().buffer)
    for (const k of ['colour', 'normal', 'mask']) if (m[k]) sections[m[k]] = section(m[k]).slice()
  }
  const { levels: _levels, ...rest } = header
  const v1 = decodeHuskPack(writeContainer(HUSK_MAGIC, { ...rest, version: 1 }, sections))
  assert.equal(v1.levels.length, 1, 'a version 1 pack has level 0 only')
  assert.equal(v1.levels[0].parts.length, header.parts.length)
  assert.deepEqual(huskDrawPlan(v1.header, 0).draws.length > 0, true, 'the page plans a version 1 pack')
  ok('a pane over its budget and a missing level fail; a version 1 pack still reads as level 0')
}

// ── Panel and pane bindings (#1150): what a mesh car detaches and shatters ──
// Written here, not read from the packer: Rust `PANEL_ZONES` (engine/core/src/bodies/living.rs) and the part each panel
// hides (page/hero-vehicle.ts `PANEL_PART_MASKS`, HERO_PART_ID numbers). Front is +x, right +z; the body grid is the
// record's, a pack point p is body cell floor(p / 4 + size / 2) in x and z, floor(p.y / 4) in y (page/husk-car.ts).
const ZONES = [
  [0.88, 1.00, 0.10, 0.48, 0.04, 0.96], [0.00, 0.12, 0.10, 0.50, 0.04, 0.96], [0.72, 0.92, 0.42, 0.68, 0.10, 0.90],
  [0.06, 0.24, 0.44, 0.74, 0.10, 0.90], [0.29, 0.69, 0.14, 0.66, 0.00, 0.18], [0.29, 0.69, 0.14, 0.66, 0.82, 1.00],
]
const PANEL_PARTS = [1, 2, 3, 4, 5, 6]
const BODY = 0, COCKPIT = 10, GLASS = 11, LAMPS_FRONT = 12, LAMPS_REAR = 13
const IN_BOX = 0.85, BOX_REACH = 2
/** What a person would see go wrong when a mesh car loses a panel or a pane: every fault, in words. */
const bindingFaults = (pack, { panes: wantPanes = 0, glass = null } = {}) => {
  const out = [], b = pack.header.bindings
  if (!(pack.header.version >= 3) || !b) return [`no bindings (pack version ${pack.header.version}): repack with sf/husk-pack.mjs`]
  const top = pack.levels[0]
  // The record's grid, as the bake makes it (core/src/bake.rs `pose`, pad 2 fine cells, the car's length in 2.5 cm
  // cells, coarsened by 4 rounding up), and each panel's box in it.
  const outside = top.parts.find((p) => p.name === 'outside')
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < outside.vertex.length; i += 9) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], outside.vertex[i + k]); hi[k] = Math.max(hi[k], outside.vertex[i + k]) }
  const size = b.bodyFrom === 'record' ? b.body : [Math.round(pack.header.lengthMm / 25) + 4, Math.ceil(hi[1] - 1e-6) + 4, Math.ceil(Math.max(-lo[2], hi[2]) - 1e-6) * 2 + 4].map((n) => Math.ceil(n / 4))
  if (b.body.join() !== size.join()) out.push(`body grid ${b.body.join('x')}, the bake's is ${size.join('x')}`)
  const span = (n, f0, f1) => { const a = Math.min(n - 1, Math.max(0, Math.floor(Math.fround(n * Math.fround(f0))))); return [a, Math.min(n, Math.max(a + 1, Math.ceil(Math.fround(n * Math.fround(f1)))))] }
  const boxes = ZONES.map(([s0, s1, y0, y1, w0, w1]) => [span(size[0], s0, s1), span(size[1], y0, y1), span(size[2], w0, w1)])
  const paneIds = new Set(b.panes.map((p) => p.id))
  for (const p of b.panes) if (!(p.zone >= 0 && p.zone <= 3)) out.push(`pane ${p.id}: zone ${p.zone}`)
  if (b.panes.length < wantPanes) out.push(`${b.panes.length} panes, want at least ${wantPanes}`)
  // Pieces joined by shared edges (vertices welded by position): what comes off when a range is dropped.
  const pieces = (p, first, count) => {
    const weld = new Map(), wid = (i) => { const k = `${Math.round(p.vertex[i * 9] * 1000)},${Math.round(p.vertex[i * 9 + 1] * 1000)},${Math.round(p.vertex[i * 9 + 2] * 1000)}`; if (!weld.has(k)) weld.set(k, weld.size); return weld.get(k) }
    const n = count / 3, parent = Int32Array.from({ length: n }, (_, i) => i), edge = new Map()
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
    for (let t = 0; t < n; t++) {
      const w = [0, 1, 2].map((k) => wid(p.index[first + t * 3 + k]))
      for (let e = 0; e < 3; e++) {
        const x = w[e], y = w[(e + 1) % 3]
        if (x === y) continue
        const key = x < y ? `${x},${y}` : `${y},${x}`
        if (edge.has(key)) { const r1 = find(edge.get(key)), r2 = find(t); if (r1 !== r2) parent[r1] = r2 } else edge.set(key, t)
      }
    }
    let roots = 0
    for (let t = 0; t < n; t++) if (find(t) === t) roots++
    return roots
  }
  /** Area, area-weighted middle and normal of a range's triangles. */
  const measure = (p, first, count) => {
    let area = 0
    const mid = [0, 0, 0], nrm = [0, 0, 0]
    for (let t = first; t < first + count; t += 3) {
      const v = [0, 1, 2].map((k) => p.index[t + k] * 9)
      const e1 = [0, 1, 2].map((k) => p.vertex[v[1] + k] - p.vertex[v[0] + k]), e2 = [0, 1, 2].map((k) => p.vertex[v[2] + k] - p.vertex[v[0] + k])
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
      const vn = [0, 1, 2].map((k) => p.vertex[v[0] + 3 + k] + p.vertex[v[1] + 3 + k] + p.vertex[v[2] + 3 + k])
      const flip = n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2] < 0 ? -1 : 1
      const a = Math.hypot(...n) / 2
      area += a
      for (let k = 0; k < 3; k++) { mid[k] += a * (p.vertex[v[0] + k] + p.vertex[v[1] + k] + p.vertex[v[2] + k]) / 3; nrm[k] += flip * n[k] / 2 }
    }
    return { area, mid: mid.map((x) => x / (area || 1)), nrm }
  }
  const topArea = new Map()
  for (const L of pack.levels) {
    const seenPanes = new Set(), panelArea = new Map()
    for (const p of L.parts) {
      const tag = `L${L.level} ${p.name}`
      if (!Array.isArray(p.ranges)) { out.push(`${tag}: no ranges`); continue }
      // The ranges tile the index buffer: no gap (a face no binding owns) and no overlap (a face drawn twice).
      let at = 0
      const keys = new Set()
      for (const [part, pane, first, count] of p.ranges) {
        if (first !== at) out.push(`${tag}: range at ${first}, expected ${at}`)
        if (count <= 0 || count % 3) out.push(`${tag}: range of ${count} indices`)
        at = first + count
        const key = `${part}/${pane}`
        if (keys.has(key)) out.push(`${tag}: ${key} split in two ranges`)
        keys.add(key)
        if (p.kind === 'cabin' && part !== COCKPIT) out.push(`${tag}: cabin triangles as part ${part}`)
        if (p.kind === 'glass' && (lampCover(p.name) ? ![LAMPS_FRONT, LAMPS_REAR].includes(part) : part !== GLASS)) out.push(`${tag}: pane triangles as part ${part}`)
        if (p.kind === 'paint' && (isLampPart(p.name) ? ![LAMPS_FRONT, LAMPS_REAR].includes(part) : ![BODY, GLASS, ...PANEL_PARTS].includes(part))) out.push(`${tag}: paint triangles as part ${part}`)
        if ((part === GLASS) !== (pane >= 0)) out.push(`${tag}: part ${part} with pane ${pane}`)
        if (pane >= 0 && !paneIds.has(pane)) out.push(`${tag}: pane ${pane} not in the header`)
        if (count <= 0 || count % 3 || (part !== GLASS && PANEL_PARTS.indexOf(part) < 0)) continue
        // Every panel and pane, at every level, comes off as one sheet where it says it is.
        const n = pieces(p, first, count)
        const what = pane >= 0 ? `pane ${pane}` : `panel ${PANEL_PARTS.indexOf(part)}`
        if (n !== 1) out.push(`${tag}: ${what} comes off in ${n} pieces`)
        const m = measure(p, first, count)
        if (pane >= 0) {
          seenPanes.add(pane)
          const zone = b.panes.find((q) => q.id === pane)?.zone
          const side = zone === 2 ? m.mid[2] < 0 : zone === 3 ? m.mid[2] > 0 : true
          const facing = zone === 0 ? m.nrm[0] > 0 : zone === 1 ? m.nrm[0] < 0 : true
          if (!side || !facing) out.push(`${tag}: ${what} (${['front', 'rear', 'left', 'right'][zone]}) is not where its triangles are`)
        } else {
          const panel = PANEL_PARTS.indexOf(part)
          panelArea.set(panel, (panelArea.get(panel) ?? 0) + m.area)
          if ((panel === 4 && m.mid[2] >= 0) || (panel === 5 && m.mid[2] <= 0)) out.push(`${tag}: ${what} on the other side of the car`)
          if (panel < 2 && (panel === 0 ? m.mid[0] <= 0 : m.mid[0] >= 0)) out.push(`${tag}: ${what} at the wrong end of the car`)
        }
      }
      if (at !== p.indexCount) out.push(`${tag}: ranges cover ${at} of ${p.indexCount} indices`)
    }
    if (L === top) {
      for (const id of paneIds) if (!seenPanes.has(id)) out.push(`L${L.level}: pane ${id} has no triangles`)
      for (const [k, a] of panelArea) topArea.set(k, a)
    } else if (L.level <= 2) {
      // L1 and L2 still draw glass: every pane whose part is at the level keeps its triangles there.
      for (const pn of b.panes) if (L.parts.some((p) => p.name === pn.part) && !seenPanes.has(pn.id)) out.push(`L${L.level}: pane ${pn.id} has no triangles`)
    }
    if (L !== top && L.level <= 3) {
      // What the top level can drop, every level that still has a body must drop too.
      // L1 keeps half; the far levels (4,000 and 1,200 triangles a body) a quarter: car2nb's small trunk keeps 44 % at L2.
      const keep = L.level >= 2 ? 0.25 : 0.5
      for (const [k, a] of topArea) if ((panelArea.get(k) ?? 0) < keep * a) out.push(`L${L.level}: panel ${k} has ${Math.round(100 * (panelArea.get(k) ?? 0) / a)} % of its top-level area`)
    }
  }
  // At the top level each panel lies in the box the physics takes off. Its edge may run a triangle past it and a hole
  // it closes (a handle recess, a vent) may reach past it: at least IN_BOX of its area inside, none more than BOX_REACH
  // cells out.
  for (const p of top.parts) {
    for (const [part, , first, count] of p.ranges) {
      const panel = PANEL_PARTS.indexOf(part)
      if (panel < 0) continue
      let inBox = 0, far = 0, area = 0
      for (let t = first; t < first + count; t += 3) {
        const v = [0, 1, 2].map((k) => p.index[t + k] * 9)
        const m = [0, 1, 2].map((k) => (p.vertex[v[0] + k] + p.vertex[v[1] + k] + p.vertex[v[2] + k]) / 3)
        const e1 = [0, 1, 2].map((k) => p.vertex[v[1] + k] - p.vertex[v[0] + k]), e2 = [0, 1, 2].map((k) => p.vertex[v[2] + k] - p.vertex[v[0] + k])
        const a = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2
        const c = [Math.floor(m[0] / 4 + size[0] / 2), Math.floor(m[1] / 4), Math.floor(m[2] / 4 + size[2] / 2)]
        const off = Math.max(...boxes[panel].map(([l, h], k) => Math.max(l - c[k], c[k] - (h - 1), 0)))
        area += a
        if (off === 0) inBox += a
        if (off > BOX_REACH) far += a
      }
      if (inBox < IN_BOX * area) out.push(`${p.name}: ${(100 * inBox / area).toFixed(1)} % of panel ${panel} in its box, want ${IN_BOX * 100} %`)
      if (far > 0) out.push(`${p.name}: ${(100 * far / area).toFixed(1)} % of panel ${panel} more than ${BOX_REACH} cells past its box`)
    }
  }
  // The mask map's glass, read again here: the panes hold most of it and are mostly glass (four samples a triangle).
  if (glass) {
    // The mask is the part's (`pack.parts`), the geometry the top level's.
    const part = top.parts.find((p) => p.name === 'outside'), maskBytes = pack.parts.find((p) => p.name === 'outside')?.maskBytes
    const m = maskBytes ? readPng(maskBytes) : null
    if (!m) out.push('outside: no mask map to bind glass from')
    else {
      const W = [[1 / 3, 1 / 3, 1 / 3], [2 / 3, 1 / 6, 1 / 6], [1 / 6, 2 / 3, 1 / 6], [1 / 6, 1 / 6, 2 / 3]]
      let all = 0, held = 0, paneArea = 0
      for (const [, pane, first, count] of part.ranges) for (let t = first; t < first + count; t += 3) {
        const v = [0, 1, 2].map((k) => part.index[t + k] * 9)
        const e1 = [0, 1, 2].map((k) => part.vertex[v[1] + k] - part.vertex[v[0] + k]), e2 = [0, 1, 2].map((k) => part.vertex[v[2] + k] - part.vertex[v[0] + k])
        const area = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2
        let on = 0
        for (const w of W) {
          const u = w[0] * part.vertex[v[0] + 6] + w[1] * part.vertex[v[1] + 6] + w[2] * part.vertex[v[2] + 6], vv = w[0] * part.vertex[v[0] + 7] + w[1] * part.vertex[v[1] + 7] + w[2] * part.vertex[v[2] + 7]
          const x = Math.min(m.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * m.width))), y = Math.min(m.height - 1, Math.max(0, Math.floor((vv - Math.floor(vv)) * m.height)))
          if (m.data[(y * m.width + x) * 4] > 127) on++
        }
        all += area * on / 4
        if (pane >= 0) { held += area * on / 4; paneArea += area }
      }
      const coverage = all ? held / all : 0, purity = paneArea ? held / paneArea : 0
      if (coverage < glass.coverage) out.push(`panes hold ${(coverage * 100).toFixed(1)} % of the mask's glass, want ${glass.coverage * 100} %`)
      if (purity < glass.purity) out.push(`panes are ${(purity * 100).toFixed(1)} % glass, want ${glass.purity * 100} %`)
    }
  }
  return out
}
/** A part's triangles as sorted vertex triples, sorted: equal for two index buffers that hold the same faces in any order. */
const faceSet = (index) => {
  const out = []
  for (let t = 0; t < index.length; t += 3) out.push([index[t], index[t + 1], index[t + 2]].sort((a, b) => a - b).join(','))
  return out.sort()
}
{
  // The big car with a mask map that marks four windows (front, rear, both sides) round its top, one across the UV seam.
  const { nodes, manifest } = bigCar({ panes: false })
  const glassAt = (u, v) => u > 0.15 && u < 0.3 && [[-0.06, 0.06], [0.94, 1.06], [0.44, 0.56], [0.18, 0.32], [0.68, 0.82]].some(([a, z]) => v > a && v < z)
  nodes[0].normals = nodes[0].normals.map((v) => -v) // the grid's own normals face in; a body's face out
  nodes[0].maskPng = patternPng(256, 256, (u, v) => (glassAt(u, v) ? [255, 0, 0, 0] : [0, 0, 0, 0]))
  const read = readGlbParts(glb(nodes))
  const t0 = performance.now()
  const pack = decodeHuskPack(packHusk(read, manifest))
  const ms = Math.round(performance.now() - t0)
  const want = { panes: 4, glass: { coverage: 0.9, purity: 0.9 } }
  assert.deepEqual(bindingFaults(pack, want), [])
  assert.deepEqual(pack.header.bindings.panes.map((p) => p.zoneName), ['front', 'rear', 'left', 'right'], 'one pane per window zone, the windscreen welded across the UV seam')
  const missing = pack.header.bindings.panels.filter((p) => p.triangles === 0).map((p) => p.name)
  // The egg is 1 m tall and round: at hood height (0.42 to 0.68 of it) its skin over the hood box faces sideways.
  assert.deepEqual(missing, ['hood'], 'every panel binds on the synthetic body but the hood it has no top for')
  // No face lost or added: a part under its level-0 budget keeps the GLB's vertices, so its faces are the GLB's, reordered.
  const small = syntheticCar(), smallRead = readGlbParts(glb(small.nodes)), smallPack = decodeHuskPack(packHusk(smallRead, small.manifest))
  for (const p of smallRead) assert.deepEqual(faceSet(smallPack.levels[0].parts.find((q) => q.name === p.name).index), faceSet(p.indices), `${p.name}: the same faces`)
  ok(`bindings: panels (${pack.header.bindings.panels.map((p) => `${p.name} ${p.triangles}`).join(', ')}), ${pack.header.bindings.panes.length} panes, glass ${JSON.stringify(pack.header.bindings.glass)}, every level tiled, packed in ${ms} ms`)

  // It must fail on a pack with no bindings, a gap in a part's ranges, doors swapped left for right, and a lost pane.
  const strip = (pk) => ({ ...pk, header: { ...pk.header, version: 2, bindings: undefined } })
  assert.match(bindingFaults(strip(pack), want)[0], /no bindings/)
  const edit = (fn) => { const c = { ...pack, header: structuredClone(pack.header), levels: pack.levels.map((L) => ({ ...L, parts: L.parts.map((p) => ({ ...p, ranges: p.ranges.map((r) => [...r]) })) })) }; fn(c); return c }
  const gap = edit((c) => { const r = c.levels[0].parts[0].ranges; r[1][2] += 3; r[1][3] -= 3 })
  assert.ok(bindingFaults(gap, want).some((f) => /range at|cover/.test(f)), 'a gap in the ranges fails')
  const swapped = edit((c) => { for (const r of c.levels[0].parts[0].ranges) if (r[0] === 5 || r[0] === 6) r[0] = 11 - r[0] })
  assert.ok(bindingFaults(swapped, want).some((f) => /other side/.test(f)), 'doors swapped left for right fail')
  const panesSwapped = edit((c) => { for (const L of c.levels) for (const p of L.parts) for (const r of p.ranges) if (r[1] === 2 || r[1] === 3) r[1] = 5 - r[1] })
  assert.ok(bindingFaults(panesSwapped, want).some((f) => /pane [23] \((left|right)\) is not where/.test(f)), 'left and right panes swapped in every range fail')
  const flatL1 = edit((c) => { for (const r of c.levels[1].parts[0].ranges) { r[0] = BODY; r[1] = -1 } })
  assert.ok(bindingFaults(flatL1, want).some((f) => /^L1: panel \d has 0 %/.test(f)), 'a level with its panels dropped fails')
  const lostL1 = edit((c) => { for (const r of c.levels[1].parts[0].ranges) if (r[1] === 2) { r[0] = BODY; r[1] = -1 } })
  assert.ok(bindingFaults(lostL1, want).some((f) => /^L1: pane 2 has no triangles/.test(f)), 'a pane lost at L1 only fails')
  const lost = edit((c) => { for (const r of c.levels[0].parts[0].ranges) if (r[1] === 2) { r[0] = BODY; r[1] = -1 } })
  assert.ok(bindingFaults(lost, want).some((f) => /pane 2 has no triangles/.test(f)), 'a pane with no triangles fails')
  const thin = decodeHuskPack(packHusk(read.map((p) => ({ ...p, maskPng: null })), manifest))
  assert.ok(bindingFaults(thin, want).some((f) => /0 panes|no mask map/.test(f)), 'a body with no mask map has no panes and fails')
  ok('a pack with no bindings, a gap, swapped doors, swapped panes, a level with no panels, a pane lost at the top or at L1 and an unmasked body all fail')

  // A cut-pane car: each pane_* node is one pane of its own zone; its panels bind as the uncut body's do.
  const tint = [0.02, 0.025, 0.03, 0.75], at = (name, shape) => grid(name, 20, 20, shape, { uvs: null, tint })
  const cutNodes = [...bigCar({ panes: false }).nodes, at('pane_windscreen', (u, v) => [1.2 + 0.2 * v, 0.95 - 0.2 * v, -0.4 + 0.8 * u]),
    at('pane_rear', (u, v) => [-1.2 - 0.2 * v, 0.95 - 0.2 * v, 0.4 - 0.8 * u]), at('pane_left_rear_door', (u, v) => [-0.2 + 0.6 * u, 0.7 + 0.2 * v, -0.85])]
  const cut = decodeHuskPack(packHusk(readGlbParts(glb(cutNodes)), manifest))
  assert.deepEqual(bindingFaults(cut, { panes: 3 }), [])
  assert.deepEqual(cut.header.bindings.panes.map((p) => [p.part, p.source, p.zoneName]), [['pane_windscreen', 'node', 'front'], ['pane_rear', 'node', 'rear'], ['pane_left_rear_door', 'node', 'left']])
  // A lamp's clear cover is glass with no window (#1970): its name says left, yet the left window's crack must not reach it.
  const covered = decodeHuskPack(packHusk(readGlbParts(glb([...cutNodes, at('pane_lamp_left', (u, v) => [1.9 + 0.05 * v, 0.6 + 0.1 * v, -0.8 + 0.2 * u])])), manifest))
  assert.deepEqual(bindingFaults(covered, { panes: 3 }), [])
  assert.deepEqual(covered.header.bindings.panes, cut.header.bindings.panes, 'a lamp cover adds no pane')
  const covers = covered.levels.map((l) => l.parts.find((p) => p.name === 'pane_lamp_left'))
  assert.deepEqual(covers.map(Boolean), [true, true, false, false, false], 'a lamp cover goes where panes turn opaque')
  for (const p of covers.slice(0, 2)) assert.deepEqual([p.kind, p.ranges], ['glass', [[LAMPS_FRONT, -1, 0, p.index.length]]])
  ok('a lamp cover draws as clear glass near, belongs to no window, and is gone from level 2')
  ok(`cut panes: ${cut.header.bindings.panes.map((p) => `${p.part} -> ${p.zoneName}`).join(', ')}`)
}

// ── Normal map precision (#976): octahedral 12-bit, from an 8- or 16-bit PNG ──
{
  const DEG = 180 / Math.PI
  const angle = (a, b) => DEG * Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b)))))
  /** An RGB PNG of 8 or 16 bits whose texel (x, y) is `at(x, y)`, components in 0..1. */
  const rgbPng = (w, h, depth, at) => {
    const chunk = (type, data) => {
      const b = Buffer.alloc(12 + data.length)
      b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8)
      b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length)
      return b
    }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = 2
    const bpp = depth / 8 * 3, stride = w * bpp, raw = Buffer.alloc((stride + 1) * h), max = depth === 16 ? 65535 : 255
    let prev = Buffer.alloc(stride)
    for (let y = 0; y < h; y++) {
      const line = Buffer.alloc(stride), f = y % 5 // every filter type in turn, so the reader's unfiltering is exercised
      for (let x = 0; x < w; x++) at(x, y).forEach((c, k) => { const v = Math.round(c * max); if (depth === 16) line.writeUInt16BE(v, x * bpp + k * 2); else line[x * bpp + k] = v })
      raw[y * (stride + 1)] = f
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        const pred = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0
        raw[y * (stride + 1) + 1 + i] = (line[i] - pred) & 255
      }
      prev = line
    }
    return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
  }
  // A gentle gradient, the slow curvature a clear coat reflects: tilted -8..8 degrees along x and -5..5 along y.
  const W = 128, H = 96
  const field = (x, y) => { const v = [Math.tan(((x + 0.5) / W - 0.5) * 16 / DEG), Math.tan(((y + 0.5) / H - 0.5) * 10 / DEG), 1], l = Math.hypot(...v); return v.map((c) => c / l) }
  const asRgb = (x, y) => field(x, y).map((c) => c * 0.5 + 0.5)
  const png16 = rgbPng(W, H, 16, asRgb), png8 = rgbPng(W, H, 8, asRgb)

  // The 16-bit reader keeps every bit; its 8-bit form rounds; an 8-bit PNG still reads as before.
  const wide = readPng16(png16), narrow = readPng(png16), eight = readPng(png8)
  let wideOff = 0, narrowOff = 0
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const want = asRgb(x, y), t = (y * W + x) * 4
    for (let k = 0; k < 3; k++) {
      wideOff = Math.max(wideOff, Math.abs(wide.data[t + k] - Math.round(want[k] * 65535)))
      narrowOff = Math.max(narrowOff, Math.abs(narrow.data[t + k] - Math.round(want[k] * 255)), Math.abs(eight.data[t + k] - Math.round(want[k] * 255)))
    }
    assert.equal(wide.data[t + 3], 65535)
  }
  assert.equal(wide.depth, 16)
  assert.equal(wideOff, 0, 'readPng16 reads a 16-bit PNG exactly')
  assert.ok(narrowOff <= 1, `readPng rounds a 16-bit PNG to 8 bits (off by ${narrowOff})`)

  // Through the pack: a car whose outside carries the 16-bit map; decode the section it wrote.
  const { nodes, manifest } = syntheticCar()
  const errorOf = (normalPng) => {
    nodes[0].normalPng = normalPng
    const pack = decodeHuskPack(packHusk(readGlbParts(glb(nodes)), manifest))
    const part = pack.parts.find((p) => p.name === 'outside')
    assert.equal(part.normal, 'outside.normalOct')
    assert.deepEqual(part.normalMap, { encoding: NORMAL_OCT_ENCODING, bits: 12, width: W, height: H })
    const pairs = decodeNormalOctSection(part.normalBytes, W, H)
    let max = 0, maxF16 = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x, u = octFromStored(pairs[t * 2]), v = octFromStored(pairs[t * 2 + 1])
      max = Math.max(max, angle(octDecode(u, v), field(x, y)))
      // What the page's rg16float texture holds: the same coordinates rounded to half floats.
      maxF16 = Math.max(maxF16, angle(octDecode(Math.f16round(u), Math.f16round(v)), field(x, y)))
    }
    return { max, maxF16 }
  }
  const packed16 = errorOf(png16)
  assert.ok(packed16.max < 0.05, `a 16-bit gradient packs and decodes within 0.05 degrees (max ${packed16.max.toFixed(4)})`)
  // The negative control: the same field as today's 8-bit RGB map, decoded as the page used to (rgb * 2 - 1).
  let rgb8 = 0
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const t = (y * W + x) * 4
    rgb8 = Math.max(rgb8, angle([0, 1, 2].map((k) => eight.data[t + k] / 255 * 2 - 1), field(x, y)))
  }
  assert.ok(rgb8 > 0.05, `the same gradient as an 8-bit RGB map is off by more than 0.05 degrees (max ${rgb8.toFixed(3)})`)
  const packed8 = errorOf(png8)
  ok(`normal map: a 16-bit gradient packs within ${packed16.max.toFixed(4)} deg (${packed16.maxF16.toFixed(4)} as rg16float); as 8-bit RGB it was ${rgb8.toFixed(3)} deg (${packed8.max.toFixed(3)} packed from 8-bit); 16-bit PNG reader exact`)

  // The codec: the precise quantiser over the whole sphere (the lower half folds), and the section's row deltas in bands.
  let seed = 976, worst = 0
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }
  for (let i = 0; i < 20000; i++) {
    const z = rand() * 2 - 1, a = rand() * Math.PI * 2, r = Math.sqrt(1 - z * z), n = [r * Math.cos(a), r * Math.sin(a), z]
    const [qu, qv] = octQuantise(...n)
    worst = Math.max(worst, angle(octDecode(octFromStored(qu), octFromStored(qv)), n))
  }
  assert.ok(worst < 0.05, `octahedral 12-bit over the sphere within 0.05 degrees (max ${worst.toFixed(4)}, seed 976)`)
  assert.deepEqual(octDecode(octFromStored(2047), octFromStored(2047)), [0, 0, 1], 'the flat normal is exact')
  const pairs = Uint16Array.from({ length: 37 * 23 * 2 }, () => Math.floor(rand() * 4095))
  const bytes = encodeNormalOctSection(pairs, 37, 23)
  assert.deepEqual(decodeNormalOctSection(bytes, 37, 23), pairs, 'the section round-trips')
  const reader = normalOctRows(bytes, 37, 23), out = []
  for (let band; (band = reader.next(5));) out.push(...band.data)
  assert.deepEqual(Uint16Array.from(out), pairs, 'the section round-trips in bands of rows, as the page reads it')
  assert.throws(() => normalOctRows(bytes.subarray(4), 37, 23), /section is/, 'a short section is refused')
  // Odd-size 5x1 -> 2x1 phone reduction weights the shared middle texel at 0.5, not 1.0, and non-square mip chains count every level's bytes.
  const s45 = Math.SQRT1_2
  const ds = downsampleNormals({ width: 5, height: 1, normals: Float32Array.from([0, 0, 1, 0, 0, 1, s45, 0, s45, 0, 0, 1, 0, 0, 1]) }, 2)
  assert.equal(ds.width, 2)
  const want5 = [0.5 * s45, 0, 2.0 + 0.5 * s45]
  assert.ok(angle([...ds.normals.subarray(0, 3)], want5) < 0.01 && angle([...ds.normals.subarray(3, 6)], want5) < 0.01, 'odd 5x1 -> 2x1 downsampleNormals weights the middle texel by 0.5')
  assert.equal(mipChainBytes(1024, 1, 4), 8188, '1024x1 mip chain sums exact level sizes (8188 B, not 4/3 approximation 5461 B)')
  ok(`octahedral codec: ${worst.toFixed(4)} deg over 20,000 directions; odd 5x1 weights and non-square mipChainBytes exact; the section round-trips whole and in bands`)
}

// ── Phone variant (#961): top level L1 + 1K textures, GPU allocation <= 30 MB per model ──
{
  const { nodes, manifest } = bigCar({ panes: true })
  // Give the synthetic car real 2K colour + 2K normal + 1K cabin textures (matching real desktop cars' ~60 MB GPU footprint).
  const tex2kColour = png(2048, 2048, [180, 90, 60, 255])
  const tex2kNormal = png(2048, 2048, [128, 128, 255, 255])
  const tex1kCabin = png(1024, 1024, [70, 50, 40, 255])
  nodes[0].basePng = tex2kColour
  nodes[0].normalPng = tex2kNormal
  const tex2kMat = png(2048, 2048, [255, 64, 0, 255])
  nodes[0].materialPng = tex2kMat
  nodes[1].basePng = tex1kCabin
  const read = readGlbParts(glb(nodes))

  const deskBytes = packHusk(read, manifest, { variant: 'desktop' })
  const deskPack = decodeHuskPack(deskBytes)
  const deskGpu = huskGpuBytes(deskBytes)
  assert.ok(deskGpu.total > HUSK_PHONE_MAX_BYTES, `desktop pack with 2K textures (${(deskGpu.total / 1e6).toFixed(1)} MB) exceeds the 30 MB phone budget`)
  assert.deepEqual(pngDimensions(deskPack.parts.find((p) => p.name === 'outside').materialBytes), { width: 2048, height: 2048 }, 'desktop keeps full 2K material map')
  assert.ok(deskGpu.textureList.some((t) => t.slot === 'material' && t.name === 'outside.material'), 'huskGpuBytes counts material texture')
  const maxBytes = deskBytes.length - 1024 * 1024
  const fitted = packHusk(read, manifest, { maxBytes })
  const fittedBody = decodeHuskPack(fitted).parts.find(p => p.name === 'outside')
  assert.ok(fitted.length <= maxBytes && fittedBody.normalMap.width > 1900 && fittedBody.normalMap.width < 2048)
  assert.deepEqual(fittedBody.colourBytes, deskPack.parts.find(p => p.name === 'outside').colourBytes)
  assert.throws(() => packHusk(read, manifest, { maxBytes: 1024 }), /No room/)

  const phoneBytes = packHusk(read, manifest, { variant: 'phone' })
  const phonePack = decodeHuskPack(phoneBytes)
  const phoneGpu = huskGpuBytes(phoneBytes)
  const intelGpu = huskGpuBytes(phoneBytes, { separatePaintCorners: true })
  const extra = huskDrawPlan(phonePack.header, 1, true).vertices - huskDrawPlan(phonePack.header, 1).vertices
  assert.ok(extra > 0, 'the nearest paint mesh has shared vertices')
  assert.equal(intelGpu.total - phoneGpu.total, extra * (9 + 9) * 4, 'only Intel allocates extra paint vertices and frames')
  assert.equal(phonePack.header.variant, 'phone')
  assert.deepEqual(phonePack.levels.map((L) => L.level), [1, 2, 3, 4], 'phone variant omits L0 and keeps L1..L4')
  assert.ok(phonePack.levels[0].triangles <= (42000 + 4000 + 2000) * BUDGET_SLACK, `phone top level L1 within budget (${phonePack.levels[0].triangles} tris)`)
  for (const t of phoneGpu.textureList) {
    assert.ok(t.width <= 1024 && t.height <= 1024, `phone texture ${t.name} capped at 1K (${t.width}x${t.height})`)
  }
  const outsidePart = phonePack.parts.find((p) => p.name === 'outside')
  assert.deepEqual(pngDimensions(outsidePart.colourBytes), { width: 1024, height: 1024 }, '2K colour downsampled to 1K')
  assert.deepEqual([outsidePart.normalMap.width, outsidePart.normalMap.height, outsidePart.normalBytes.byteLength], [1024, 1024, 1024 * 1024 * 4], '2K normal downsampled to 1K (octahedral, 4 bytes a texel)')
  assert.deepEqual(pngDimensions(outsidePart.materialBytes), { width: 1024, height: 1024 }, '2K material map downsampled to 1K')
  assert.ok(phoneGpu.total <= HUSK_PHONE_MAX_BYTES, `phone pack GPU memory ${(phoneGpu.total / 1e6).toFixed(2)} MB must be <= ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB`)
  for (const lv of [1, 2, 3, 4]) {
    const plan = huskDrawPlan(phonePack.header, lv)
    assert.ok(plan.draws.length > 0 && plan.draws.every((d) => d.firstIndex + d.indexCount <= plan.indices), `huskDrawPlan handles phone L${lv}`)
  }
  assert.throws(() => huskDrawPlan(phonePack.header, 0), /no level 0/, 'phone pack explicitly lacks L0')
  assert.deepEqual(bindingFaults(phonePack, { panes: 3 }), [], 'the phone pack carries the same bindings from L1')
  assert.throws(() => packHusk(read, manifest, { variant: 'bogus' }), /unknown husk variant/)
  assert.throws(() => packHusk(read, manifest, { variant: 'phone', maxTextureSize: 2048 }), /exceeds 30 MB budget/, 'packHusk throws before writing when a phone pack exceeds 30 MB GPU budget')
  // Release-path validator (`sf/build.mjs --husk` / `--husk-dir`): accepts `<id>.bin` and `<id>.phone.bin`, refuses bad names/magic/L0-on-phone/oversize.
  const deskInfo = inspectHuskPackFile('rove.bin', deskBytes, { release: true })
  assert.equal(deskInfo.id, 'rove')
  assert.equal(deskInfo.variant, 'desktop')
  const phoneInfo = inspectHuskPackFile('rove.phone.bin', phoneBytes, { release: true })
  assert.equal(phoneInfo.id, 'rove')
  assert.equal(phoneInfo.variant, 'phone')
  assert.equal(phoneInfo.gpuBytes, phoneGpu.total)
  assert.equal(phoneInfo.intelGpuBytes, intelGpu.total)
  assert.throws(() => inspectHuskPackFile('rove.bad.bin', deskBytes), /not named <id>\.bin or <id>\.phone\.bin/)
  assert.throws(() => inspectHuskPackFile('rove.bin', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /not an HSK1 pack/)
  assert.throws(() => inspectHuskPackFile('rove.phone.bin', deskBytes, { release: true }), /phone pack must declare levels and omit L0/)
  // Legacy v1 pack (no `levels` array, implicit L0) must also be rejected as a `.phone.bin` pack.
  const parsedPhone = readContainer(phoneBytes, HUSK_MAGIC)
  // Repeated indices cost four shared bytes each but also allocate a
  // vertex and tangent frame per independent Intel paint corner.
  const crowded = structuredClone(parsedPhone.header)
  const paint = crowded.parts.find(p => p.kind === 'paint')
  const near = crowded.levels[0].parts.find(p => p.name === paint.name)
  const extraIndices = 3 * Math.ceil((HUSK_PHONE_MAX_BYTES - intelGpu.total + 1) / (3 * (4 + 72)))
  near.indexCount += extraIndices
  const sections = Object.fromEntries(Object.keys(crowded.sections).map(name => [name, parsedPhone.section(name)]))
  paint.indexCount = near.indexCount
  crowded.levels[0].triangles += extraIndices / 3
  const indexKey = `${paint.name}.L1.index`
  sections[indexKey] = Buffer.concat([sections[indexKey], Buffer.alloc(extraIndices * 4, sections[indexKey].subarray(0, 12))])
  const packed = writeContainer(HUSK_MAGIC, crowded, sections)
  assert.ok(huskGpuBytes(packed).total <= HUSK_PHONE_MAX_BYTES)
  assert.ok(huskGpuBytes(packed, { separatePaintCorners: true }).total > HUSK_PHONE_MAX_BYTES)
  assert.throws(() => inspectHuskPackFile('rove.phone.bin', packed, { release: true }), /exceeds 30 MB budget/)
  const v1Header = { ...parsedPhone.header, version: 1 }
  delete v1Header.levels
  const v1Sections = Object.fromEntries(Object.keys(parsedPhone.header.sections).map((name) => [name, parsedPhone.section(name)]))
  const v1Bytes = writeContainer(HUSK_MAGIC, v1Header, v1Sections)
  assert.throws(() => inspectHuskPackFile('rove.phone.bin', v1Bytes, { release: true }), /phone pack must declare levels and omit L0/)
  ok(`phone variant: L1..L4 (${phonePack.levels.map((L) => `L${L.level} ${L.triangles}`).join(', ')}), 1K textures, GPU ${(phoneGpu.total / 1e6).toFixed(2)} MB <= 30 MB (desktop was ${(deskGpu.total / 1e6).toFixed(2)} MB); over-budget & release-path validators pass`)
}

// ── The phone's nearest mesh keeps its colours (#1818): no body face across two charts, no small swatch dropped ──
{
  const { nodes, manifest } = bigCar({ panes: false })
  // A dented shell with an even texture scale. Each quad joins the nearest of 1,600 jittered seeds, for charts with ragged
  // borders like an unwrapped car's, and the charts are scattered over the atlas.
  const side = 200, tiles = 40, jitter = (n) => (Math.sin(n * 127.1) * 43758.5453) % 1 * 2
  const shell = nodes[0] = grid('outside', side, side, (u, v) => [-2.3 + 4.6 * u, 0.5 + 0.5 * Math.sin(v * Math.PI) + 0.02 * Math.sin(u * 40) * Math.sin(v * 30), -0.9 + 1.8 * v], { basePng: nodes[0].basePng })
  const seeds = Array.from({ length: tiles * tiles }, (_, t) => [(t % tiles + 0.5) * 5 + jitter(t), (Math.floor(t / tiles) + 0.5) * 5 + jitter(t + 5000)])
  const made = { positions: [], normals: [], uvs: [], indices: [] }, corners = new Map()
  for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) {
    let t = 0, near = Infinity
    for (let y = Math.max(0, (j / 5 | 0) - 1); y <= Math.min(tiles - 1, (j / 5 | 0) + 1); y++) for (let x = Math.max(0, (i / 5 | 0) - 1); x <= Math.min(tiles - 1, (i / 5 | 0) + 1); x++) {
      const [sx, sy] = seeds[y * tiles + x], d = Math.hypot(i + 0.5 - sx, j + 0.5 - sy)
      if (d < near) { near = d; t = y * tiles + x }
    }
    const slot = (t * 171) % (tiles * tiles)
    const ids = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([a, b]) => {
      const x = i + a, y = j + b, key = `${t} ${x} ${y}`, k = y * (side + 1) + x
      if (!corners.has(key)) {
        corners.set(key, corners.size)
        made.positions.push(...shell.positions.subarray(k * 3, k * 3 + 3)); made.normals.push(...shell.normals.subarray(k * 3, k * 3 + 3))
        made.uvs.push((slot % tiles + 0.5 + (x - seeds[t][0]) / 24) / tiles, (Math.floor(slot / tiles) + 0.5 + (y - seeds[t][1]) / 24) / tiles)
      }
      return corners.get(key)
    })
    made.indices.push(ids[0], ids[1], ids[2], ids[0], ids[2], ids[3])
  }
  Object.assign(shell, { positions: new Float32Array(made.positions), normals: new Float32Array(made.normals), uvs: new Float32Array(made.uvs), indices: new Uint32Array(made.indices) })
  // A 16 x 12 mm ribbed red badge on a wavy black grille, each one texel of a swatch atlas.
  const flat = (part, u) => ({ ...part, uvs: part.uvs.map((_, i) => i % 2 ? 0.5 : u) })
  const grille = flat(grid('lamp_finish', 60, 60, (u, v) => [2.3 + 0.01 * Math.sin(u * 60) * Math.sin(v * 60), 0.3 + 0.3 * v, -0.5 + u]), 0.25)
  const badge = flat(grid('badge', 24, 6, (u, v) => [2.32 + 0.002 * (Math.round(u * 24) % 2), 0.4 + 0.012 * v, 0.2 + 0.016 * u]), 0.75)
  const base = grille.positions.length / 3, join = (k) => Float32Array.from([...grille[k], ...badge[k]])
  const swatches = new Uint8Array([10, 10, 12, 255, 200, 20, 30, 255])
  nodes.push({ name: 'lamp_finish', positions: join('positions'), normals: join('normals'), uvs: join('uvs'),
    indices: Uint32Array.from([...grille.indices, ...Array.from(badge.indices, (i) => i + base)]), basePng: writePng(2, 1, swatches) })
  const read = readGlbParts(glb(nodes))
  const desk = decodeHuskPack(packHusk(read, manifest)), phone = decodeHuskPack(packHusk(read, manifest, { variant: 'phone' }))
  const spanning = ({ parts }) => {
    const { vertex, index } = parts.find((p) => p.name === 'outside')
    const chart = (i) => Math.floor(vertex[i * 9 + 6] * tiles) + tiles * Math.floor(vertex[i * 9 + 7] * tiles)
    return index.filter((v, i) => i % 3 === 0 && (chart(v) !== chart(index[i + 1]) || chart(v) !== chart(index[i + 2]))).length
  }
  assert.equal(spanning(phone.levels[0]), 0, 'no phone body face spans two charts')
  assert.deepEqual(lostSwatches(desk.levels[0], phone.levels[0]), [], 'the badge stays on the phone')
  // The same shell under a budget as tight as a car's 60,000 faces are for a phone, with the guard off and on.
  const parts = desk.parts.filter((p) => p.kind === 'paint').map((p) => ({ ...p, frame: null, texels: readPng(p.colourBytes) }))
  const [loose, kept] = [0, 600].map((trim) => buildLevels(parts, [{ level: 1, body: 6000, trim }])[0])
  assert.ok(spanning(loose) > 10, `the old reduction spans charts (${spanning(loose)} faces)`)
  assert.equal(chartJumps(desk.levels[0], loose).faces, spanning(loose), 'the check that reads real packs finds the same faces')
  assert.equal(spanning(kept), 0, 'the guarded one does not')
  // A corner the full mesh does not have, as a door cut makes, pulled across the atlas.
  const torn = { parts: kept.parts.map((p) => p.name === 'outside' ? { ...p, vertex: p.vertex.slice() } : p) }
  const skin = torn.parts.find((p) => p.name === 'outside'), corner = skin.index[0] * 9
  skin.vertex[corner + 6] = skin.vertex[corner + 6] > 0.5 ? 0.001 : 0.999
  assert.ok(chartJumps(desk.levels[0], torn).faces > 0, 'a torn corner of no chart is found')
  const plain = { parts: desk.parts.filter((p) => p.name === 'outside'), levels: [{ parts: desk.levels[0].parts.filter((p) => p.name === 'outside') }] }
  assert.deepEqual([wrongColour(plain, plain).trim, wrongColour(plain, plain).shell], [0, 0], 'a car with no trim of its own has none wrong')
  assert.equal(lostSwatches(desk.levels[0], loose).length, 1, 'the old reduction drops the badge')
  assert.deepEqual(lostSwatches(desk.levels[0], kept), [], 'the guarded one keeps it')
  ok(`the phone's nearest mesh: no face across charts and the 2 cm² badge kept; unguarded, ${spanning(loose)} faces span charts and the badge goes`)
}

// ── Lamp and trim sheets a millimetre apart come back in order after a reduction (#1818) ──
{
  // Seen from the front: the shell, a black surround 2.5 mm over it and a clear lens 1 mm over that. The near surround has risen 2 mm.
  const plate = (name, x, size, colour, n = 6) => {
    const vertex = [], index = []
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) vertex.push(x, (i / n - 0.5) * size, (j / n - 0.5) * size, 1, 0, 0, 0.5, 0.5, 0)
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const a = i * (n + 1) + j; index.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1) }
    return { name, kind: 'paint', vertex: new Float32Array(vertex), index: new Uint32Array(index), texels: { width: 1, height: 1, data: new Uint8Array([...colour, 255]) } }
  }
  const car = (surround) => [plate('outside', 0, 12, [20, 40, 160]), plate('lamp_finish', surround, 8, [5, 5, 5]), plate('lamp_optics', 0.14, 6, [200, 200, 205])]
  const near = car(0.18), before = near.map((p) => p.vertex.slice()), [shell, surround, lens] = settleTrim(car(0.1), near)
  const middle = (p) => p.vertex[(3 * 7 + 3) * 9]
  assert.ok(middle(lens) > middle(surround), 'the lens is back over its surround')
  assert.deepEqual(shell.vertex, before[0], 'the shell does not move')
  assert.deepEqual(near.map((p) => p.vertex), before, 'and the parts handed in are left alone')
  for (const [i, p] of [surround, lens].entries()) for (let k = 0; k < p.vertex.length; k++) assert.ok(Math.abs(p.vertex[k] - before[i + 1][k]) * 25 < 2.001, 'no corner moves over 2 mm')
  const still = settleTrim(car(0.1), car(0.1))
  assert.deepEqual(still.map((p) => p.vertex), car(0.1).map((p) => p.vertex), 'sheets in order stay where they are')
  // The risen surround with a lip 0.25 mm deep across its middle. Pushing the surround back past the lip's foot would turn the lip over.
  const lipped = car(0.18), v = [...lipped[1].vertex], foot = v.length / 9, index = [...lipped[1].index]
  for (let i = 0; i < 7; i++) v.push(0.17, ...v.slice((21 + i) * 9 + 1, (21 + i) * 9 + 9))
  for (let i = 0; i < 6; i++) index.push(21 + i, 22 + i, foot + i, 22 + i, foot + i + 1, foot + i)
  lipped[1] = { ...lipped[1], vertex: new Float32Array(v), index: new Uint32Array(index) }
  const set = settleTrim(car(0.1), lipped)[1]
  for (let f = 0; f < index.length; f += 3) assert.ok(!turnedOver(lipped[1].vertex, set.vertex, set.index, f), `settling turned face ${f / 3} over`)
  ok('a lamp surround that cut through its lens goes back behind it, the shell untouched and no face turned over')
}

// ── The phone's nearest mesh reflects like the full one (#1818): the normal map is carried to the corners that are left ──
{
  const { nodes, manifest } = bigCar({ panes: false })
  // Panels parted by 4 cm grooves with steep walls, a few columns of the grid wide, so a reduced corner often comes from a groove's wall.
  const gap = (u) => 0.04 * Math.exp(-((((u * 10) % 1 - 0.5) / 0.08) ** 2))
  nodes[0] = grid('outside', 200, 200, (u, v) => [-2.3 + 4.6 * u, 0.5 + 0.5 * Math.sin(v * Math.PI) - gap(u), -0.9 + 1.8 * v], { basePng: nodes[0].basePng, normalPng: patternPng(512, 512, () => [128, 128, 255, 255]) })
  const read = readGlbParts(glb(nodes))
  const desk = decodeHuskPack(packHusk(read, manifest)), shell = desk.parts.find((p) => p.name === 'outside')
  // Cut until corners stand for more than their own spot, as a whole car is at a phone's budget.
  const full = { ...shell, frame: shell.frameData, texels: readPng(shell.colourBytes) }
  const near = buildLevels([full], [{ level: 1, body: 500, trim: 1 }])[0].parts[0]
  const pack = ({ bytes, meta }) => ({ parts: [{ name: 'outside', normalBytes: bytes, normalMap: meta }], levels: [{ parts: [{ ...near, frameData: near.frame }] }] })
  const map = normalsFromPng(nodes[0].normalPng)
  const before = shadingDrift(desk, pack(packNormals(map))), carried = shadingDrift(desk, pack(packNormals(carryNormals(full, near, map))))
  assert.ok(before > 0.05, `the uncarried map turns panels (${(before * 100).toFixed(1)}%)`)
  assert.ok(carried < 0.01, `the carried map does not (${(carried * 100).toFixed(1)}%)`)
  const bare = { ...pack(packNormals(map)), parts: [{ name: 'outside' }] }
  assert.deepEqual([shadingDrift(desk, bare), shadingDrift(bare, desk), shadingDrift(bare, bare)], [1, 1, 0], 'a map only one pack has is a fault')
  // Texels that no one face owns, on a map two texels wide.
  const mesh = (faces) => {
    const vertex = [], frame = []
    for (const { uvs, turn = 0 } of faces) uvs.forEach(([u, w], i) => {
      vertex.push(i === 1 ? 1 : 0, i === 2 ? 1 : 0, 0, 0, 0, 1, u, w, 0)
      frame.push(Math.cos(turn), 0, -Math.sin(turn), 0, 1, 0, Math.sin(turn), 0, Math.cos(turn))
    })
    return { vertex: new Float32Array(vertex), index: Uint32Array.from({ length: faces.length * 3 }, (_, i) => i), frame: new Float32Array(frame) }
  }
  const two = { width: 2, height: 1, normals: new Float32Array([0, 0, 1, 0.6, 0, 0.8]) }
  const left = [[0, 0], [0.5, 0], [0, 2]], dot = [[0.75, 0.5], [0.75, 0.5], [0.75, 0.5]]
  const point = mesh([{ uvs: left }, { uvs: dot }])
  assert.deepEqual(carryNormals(point, point, two).normals, two.normals, 'a face that reads one texel keeps it')
  const shared = [0, 1].map((flip) => {
    const turns = flip ? [0, 0.7] : [0.7, 0]
    const at = (t) => mesh(t.map((turn, i) => ({ uvs: left.map(([u, w]) => [u, w + (i === flip ? 0 : 0.01)]), turn })))
    return carryNormals(at([0, 0]), at(turns), two).normals
  })
  assert.deepEqual(shared[0], shared[1], 'where two faces need different values, their order does not decide')
  ok(`the phone's nearest mesh shades like the full one: ${(carried * 100).toFixed(2)}% of the body over 20° off, ${(before * 100).toFixed(1)}% with the map not carried`)
}

// ── Off by default: no import, no draw ──
{
  const boot = readFileSync(join(here, '../games/voxels-world/places/sf/main/stage-boot.ts'), 'utf8')
  const overlays = readFileSync(join(here, '../games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8')
  const imports = [...boot.matchAll(/import\(huskMod\)/g)]
  assert.equal(imports.length, 1, 'stage-boot imports the husk view in one place')
  assert.match(boot, /const ensureHusk = \(\) => husk \?\?= \(\(podiumHost \? podiumHost\.husk\(\) : import\(huskMod\)\)/, 'the import is lazy, behind ensureHusk')
  assert.match(boot, /if \(huskWanted && setHuskDisplay\) await setHuskDisplay\(true, huskParam\)/, 'the page shows the husk only when ?husk= asks')
  assert.equal([...boot.matchAll(/ensureHusk\(\)/g)].length, 1, 'only turning the switch on creates the view')
  assert.match(boot, /const huskMod = \['\/page\/husk-view', 'ts'\]\.join\('\.'\)/, 'stage-boot resolves the lazy husk-view module under /page/')
  const staticLines = boot.split('\n').filter((l) => /from\s+['"][^'"]*husk-view\.ts['"]/.test(l))
  assert.deepEqual(staticLines, ["import type { HuskView } from '../../../../../engine/page/husk-view.ts'"], 'only a type import of the husk view at the top')
  // The overlay pass reaches the view only through the one source-display slot, and its glass only when it draws.
  assert.match(overlays, /if \(drawSource && sourceDisplay\) sourceDisplay\.recordGlass\?\.\(tail\)/)
  assert.match(overlays, /if \(rSource && sourceDisplay\) sourceDisplay\.recordGlass\?\.\(rpass\)/)
  // The street's generated car (#961, page/husk-street.ts, test/husk-car.mjs) has its own slot; the workbench view none.
  assert.doesNotMatch(overlays, /husk-view|HuskView/, 'the overlay pass knows no husk view of its own')
  const view = readFileSync(join(here, 'page/husk-view.ts'), 'utf8')
  assert.match(view, /function prepare\(input: SourceDisplayInput\): boolean \{\n\s+if \(!displayOn \|\| !loaded\) return false/, 'prepare draws nothing while the switch is off')
  assert.match(view, /record\(pass\) \{\n\s+if \(!active\) return/, 'record draws nothing without a prepared frame')
  ok('off by default: the husk view is imported only by the switch, and adds no draw until it is on')
}

// A reduced arch has fewer vertices than the number of angular sectors.
// The edge through every sector must still be measured, including a tyre
// that touches the midpoint of an edge without touching either endpoint.
{
  const vertex = [], index = []
  for (let i = 0; i <= 10; i++) {
    const a = i * Math.PI / 10
    for (const r of [16, 19]) vertex.push(r * Math.cos(a), 15 + r * Math.sin(a), 34, 0, 0, 1, 0, 0, 0)
    const j = 2 * i
    if (i) index.push(j - 2, j - 1, j, j, j - 1, j + 1)
  }
  const wheel = { centre: [0, 15, 33], lip: 34, radius: 15 }
  assert.equal(huskArchFit(vertex, [wheel])[0].found, false)
  const [fit] = huskArchFit(vertex, [wheel], { index })
  assert.ok(fit.found && Math.abs(fit.dy) < 0.2 && Math.abs(fit.dx) < 0.2)
  assert.ok(huskArchFit(vertex, [{ ...wheel, radius: 15.95 }], { index })[0].clearance < 0)
  ok('an indexed arch measures the lip between sparse vertices')
}

// The last shadow level may collapse the rear glass onto a roof face. Both
// face up, but only a rearward-facing triangle may break with the back glass.
{
  const vertex = [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, -0.1, 0, 0, 1, 0, 0, 0, 0]
  const index = [0, 1, 2], source = vertex.slice()
  source[19] = 0.1
  const label = { geo: triangleGeometry(source, index), part: [GLASS], pane: [2], firstPane: 2, panes: [{ zone: 1 }] }
  assert.equal(transferLabels(label, source, index).pane[0], 2)
  assert.equal(transferLabels(label, vertex, index).pane[0], -1)
  ok('a forward-facing roof triangle cannot inherit the rear glass')
}

// The photographed opening must remain round even in a heavily reduced phone lamp.
{
  const { nodes, manifest } = bigCar({ panes: false })
  // More faces than the phone's whole trim budget, so the lamp must shrink around its pins.
  const n = 24, rows = 240
  const lamp = grid('lamp_projector', n, rows, (u, v) => {
    const radius = 0.02 + v * 0.023, angle = 2 * Math.PI * u
    return [1.96 + v * 0.014, 0.73 + radius * Math.cos(angle), 0.74 + radius * Math.sin(angle)]
  }, { basePng: png(2, 2, [50, 50, 50, 255]), extras: { nearPins: Array.from({ length: n }, (_, i) => (n + 1) * rows / 2 + i) } })
  const parts = readGlbParts(glb([...nodes, lamp]))
  const pack = decodeHuskPack(packHusk(parts, manifest, { variant: 'phone' }))
  const { vertex, index } = pack.levels[0].parts.find(p => p.name === lamp.name)
  const rim = new Set()
  for (const i of index) if (vertex[i * 9 + 7] === 0.5) rim.add(Math.round(vertex[i * 9 + 6] * n) % n)
  assert.equal(rim.size, n, 'keep all projected rim points through phone reduction')
  assert.ok(index.length < lamp.indices.length, 'other vertices still simplify')
  assert.ok(index.length / 3 <= HUSK_LAMP_MAX_TRIS.phone, `phone lamp stays <= ${HUSK_LAMP_MAX_TRIS.phone} tris (${index.length / 3})`)
  // A pinned point on a UV seam is several vertices. The copy in a scrap of a chart may go as long as the point stays (#1970).
  const torn = [], faces = [], pins = [...lamp.extras.nearPins]
  for (let r = 0; r < rows; r++) for (let c = 0; c < n; c++) { const a = r * (n + 1) + c, b = a + n + 1; faces.push(a, b, a + 1, a + 1, b, b + 1) }
  for (let i = 0; i < lamp.positions.length / 3; i++) torn.push(...[0, 1, 2].map((k) => lamp.positions[i * 3 + k] * 40), 1, 0, 0, lamp.uvs[i * 2], lamp.uvs[i * 2 + 1], 0)
  for (const pin of lamp.extras.nearPins) {
    const face = faces.indexOf(pin) - faces.indexOf(pin) % 3
    for (let j = 0; j < 3; j++) {
      const from = faces[face + j]
      faces[face + j] = torn.length / 9
      if (from === pin) pins.push(torn.length / 9)
      torn.push(...torn.slice(from * 9, from * 9 + 6), j === 1 ? 0.4 : 0.1, j === 2 ? 0.4 : 0.1, 0)
    }
  }
  const part = { name: lamp.name, kind: 'paint', vertex: Float32Array.from(torn), index: Uint32Array.from(faces), frame: null, nearPins: pins }
  const [near] = buildLevels([part], [{ level: 1, body: 500 }])[0].parts
  const points = (p, of) => new Set(Array.from(of, (i) => p.vertex.slice(i * 9, i * 9 + 3).join()))
  const left = points(near, near.index)
  assert.ok(near.nearPins.length < pins.length, 'this reduction does drop seam copies')
  assert.ok([...points(part, pins)].every((p) => left.has(p)), 'and every pinned point is still there')
  parts.at(-1).extras.nearPins = [lamp.positions.length / 3]
  assert.throws(() => packHusk(parts, manifest), /nearPins/)
  ok('the pinned projector rim stays round in the phone pack')
}

// ── Recessed 3D headlamps (#2012, #2096): dedicated lamp pool, LOD1+ emissive proxy, #2007 distance maps & #2049 exhaustTips ──
{
  const { nodes, manifest } = bigCar({ panes: false })
  // 2-swatch lamp atlas: left half dark housing (mask G=0), right half bright emissive proxy/guide (mask G=244).
  const lampCol = patternPng(16, 8, (u) => (u < 0.5 ? [20, 22, 26, 255] : [182, 190, 200, 255]))
  const lampMask = patternPng(16, 8, (u) => (u < 0.5 ? [0, 0, 0, 0] : [0, 244, 0, 0]))
  const lampMat = patternPng(16, 8, (u) => (u < 0.5 ? [0, 150, 40, 0] : [0, 30, 0, 255]))
  // Dense recessed lamp_head (6,000 tris across both sides, mostly dark housing with a small emissive strip).
  const housingL = grid('lamp_head', 40, 37, (u, v) => [2.05 - 0.05 * Math.sin(u * Math.PI), 0.58 + 0.12 * v, -0.78 + 0.28 * u])
  const housingR = grid('lamp_head', 40, 38, (u, v) => [2.05 - 0.05 * Math.sin(u * Math.PI), 0.58 + 0.12 * v, 0.50 + 0.28 * u])
  const setU = (g, fn) => { const uvs = g.uvs.slice(); for (let i = 0; i < uvs.length; i += 2) uvs[i] = fn(uvs[i], uvs[i + 1]); return uvs }
  const hBase = housingL.positions.length / 3
  const lampHead = {
    name: 'lamp_head',
    positions: Float32Array.from([...housingL.positions, ...housingR.positions]),
    normals: Float32Array.from([...housingL.normals, ...housingR.normals]),
    uvs: Float32Array.from([...setU(housingL, (u, v) => (v > 0.78 ? 0.75 : 0.25)), ...setU(housingR, (u, v) => (v > 0.78 ? 0.75 : 0.25))]),
    indices: Uint32Array.from([...housingL.indices, ...Array.from(housingR.indices, (i) => i + hBase)]),
    basePng: lampCol, maskPng: lampMask, materialPng: lampMat,
  }
  assert.equal(lampHead.indices.length / 3, 6000, 'dense source recessed headlamp (6k tris)')
  const coverL = grid('pane_lamp_left', 8, 6, (u, v) => [2.12, 0.58 + 0.12 * v, -0.78 + 0.28 * u], { uvs: null, tint: [0.1, 0.11, 0.12, 0.04] })
  const coverR = grid('pane_lamp_right', 8, 6, (u, v) => [2.12, 0.58 + 0.12 * v, 0.50 + 0.28 * u], { uvs: null, tint: [0.1, 0.11, 0.12, 0.04] })
  const pBase = coverL.positions.length / 3
  const lampHeadLod = {
    name: 'lamp_head_lod',
    positions: Float32Array.from([...coverL.positions, ...coverR.positions]),
    normals: Float32Array.from([...coverL.normals, ...coverR.normals]),
    uvs: Float32Array.from(Array.from({ length: (pBase * 2) * 2 }, (_, i) => (i % 2 === 0 ? 0.75 : 0.5))),
    indices: Uint32Array.from([...coverL.indices, ...Array.from(coverR.indices, (i) => i + pBase)]),
    basePng: lampCol, maskPng: lampMask, materialPng: lampMat,
    extras: { lodFallbackFor: 'lamp_head', minLevel: 1 },
  }
  const { desktop: dBytes, phone: pBytes } = packHuskPair(readGlbParts(glb([...nodes, lampHead, lampHeadLod, coverL, coverR])), manifest)
  const desk = decodeHuskPack(dBytes), phone = decodeHuskPack(pBytes)
  // Blocker 2: dedicated lamp pool — adding 6k-tri lamp_head never steals triangles from `outside` on phone or desktop.
  const phoneOutside = phone.levels[0].parts.find((p) => p.name === 'outside')
  const deskOutside = desk.levels[0].parts.find((p) => p.name === 'outside')
  assert.ok(phoneOutside.triangles >= 40000, `phone outside must stay >= 40k tris with lamp_head present (got ${phoneOutside.triangles})`)
  assert.ok(deskOutside.triangles >= 57000, `desktop outside stays near 60k tris with lamp_head present (got ${deskOutside.triangles})`)
  // Blocker 2: hard per-lamp caps (<= 1,800 desktop, <= 800 phone) and clean bindings.
  const deskLamp0 = desk.levels[0].parts.find((p) => p.name === 'lamp_head')
  const phoneLamp1 = phone.levels[0].parts.find((p) => p.name === 'lamp_head')
  assert.ok(deskLamp0.triangles > 0 && deskLamp0.triangles <= HUSK_LAMP_MAX_TRIS.desktop, `desktop lamp_head <= 1,800 tris (got ${deskLamp0.triangles})`)
  assert.ok(phoneLamp1.triangles > 0 && phoneLamp1.triangles <= HUSK_LAMP_MAX_TRIS.phone, `phone lamp_head <= 800 tris (got ${phoneLamp1.triangles})`)
  assert.equal(desk.parts.some((p) => p.name === 'lamp_head_lod'), false, 'lamp_head_lod folds into lamp_head with no extra part')
  assert.deepEqual(deskLamp0.ranges, [[LAMPS_FRONT, -1, 0, deskLamp0.index.length]], 'lamp_head binds to LAMPS_FRONT, no window pane')
  assert.deepEqual(phoneLamp1.ranges, [[LAMPS_FRONT, -1, 0, phoneLamp1.index.length]], 'phone lamp_head binds to LAMPS_FRONT')
  assert.deepEqual(levelFaults(desk), [], 'desktop levels pass budget & draw-plan checks with recessed lamp')
  assert.deepEqual(bindingFaults(desk), [], 'desktop bindings pass with lamp_head and pane_lamp_*')
  assert.deepEqual(bindingFaults(phone), [], 'phone bindings pass with lamp_head and pane_lamp_*')
  // Blocker 1: LOD1+ lens-wide emissive proxy on desktop L1..L4 and phone L2..L4; clear covers stay at near level and drop when proxied.
  const emissiveShare = (part) => {
    let lit = 0
    for (let i = 0; i < part.vertexCount; i++) if (part.vertex[i * 9 + 6] > 0.5) lit++
    return lit / Math.max(1, part.vertexCount)
  }
  assert.ok(emissiveShare(deskLamp0) < 0.5, 'desktop L0 keeps detailed recessed optics (housing + emissive elements)')
  assert.equal(desk.parts.find((p) => p.name === 'lamp_head').lodProxyFrom, 1, 'desktop swaps to emissive proxy at L1')
  assert.equal(phone.parts.find((p) => p.name === 'lamp_head').lodProxyFrom, 2, 'phone keeps recessed optics at L1 near and proxies at L2+')
  for (const L of desk.levels.slice(1)) {
    const lp = L.parts.find((p) => p.name === 'lamp_head')
    assert.ok(lp && lp.triangles > 0 && emissiveShare(lp) === 1, `desktop L${L.level} uses flush lens-wide emissive proxy (share ${emissiveShare(lp)})`)
    assert.equal(L.parts.some((p) => lampCover(p.name)), false, `desktop L${L.level} drops clear cover while flush proxy is active`)
  }
  assert.equal(desk.levels[0].parts.filter((p) => lampCover(p.name)).length, 2, 'desktop L0 keeps both clear covers')
  assert.equal(phone.levels[0].parts.filter((p) => lampCover(p.name)).length, 2, 'phone L1 near keeps both clear covers')
  assert.ok(emissiveShare(phoneLamp1) < 0.5, 'phone L1 near keeps recessed optics matching desktop L0')
  for (const L of phone.levels.slice(1)) {
    const lp = L.parts.find((p) => p.name === 'lamp_head')
    assert.ok(lp && lp.triangles > 0 && emissiveShare(lp) === 1, `phone L${L.level} uses flush lens-wide emissive proxy`)
    assert.equal(L.parts.some((p) => lampCover(p.name)), false, `phone L${L.level} drops clear cover at L2+`)
  }
  // Blocker 1 automatic cover fallback: even without an explicit lamp_head_lod node, pane_lamp_* synthesizes an emissive L1+ proxy
  // whose UV sits at the INTERIOR centroid of the brightest swatch (never on a border texel that bleeds dark neighbors at mip 2).
  const autoDesk = decodeHuskPack(packHusk(readGlbParts(glb([...nodes, lampHead, coverL, coverR])), manifest))
  const autoL1 = autoDesk.levels[1].parts.find((p) => p.name === 'lamp_head')
  assert.ok(autoL1 && emissiveShare(autoL1) === 1, 'automatic cover fallback maps L1 proxy onto the brightest emissive swatch')
  assert.equal(autoDesk.levels[1].parts.some((p) => lampCover(p.name)), false, 'automatic cover fallback drops pane_lamp_* at L1')
  const autoU = autoL1.vertex[6], autoV = autoL1.vertex[7]
  assert.ok(Math.abs(autoU - 0.75) < 0.08 && Math.abs(autoV - 0.5) < 0.08, `automatic cover fallback picks interior centroid UV (${autoU.toFixed(3)},${autoV.toFixed(3)}) away from dark swatch border`)

  // Blocker 2 hard cap regression (#2012 review): pinned dense lamp_head must NEVER silently exceed 800 phone / 1,800 desktop tris.
  const densePinnedLamp = grid('lamp_head', 34, 34, (u, v) => [2.25, 0.55 + 0.20 * v, -0.75 + 1.50 * u], {
    basePng: patternPng(16, 16, (u) => u < 0.5 ? [20, 20, 24, 255] : [255, 250, 240, 255]),
    maskPng: patternPng(16, 16, (u) => [0, u < 0.5 ? 0 : 255, 0, 0]),
    materialPng: patternPng(16, 16, () => [0, 40, 20, 200]),
    extras: { nearPins: Array.from({ length: 850 }, (_, i) => i) },
  })
  assert.throws(
    () => packHusk(readGlbParts(glb([...nodes, densePinnedLamp, lampHeadLod, coverL, coverR])), manifest, { variant: 'phone' }),
    /hard triangle cap|exceeds its triangle budget/,
    'pinned lamp_head that cannot meet hard 800-tri phone cap fails explicitly rather than exceeding cap',
  )

  // Combined front + rear recessed optics (#2012 + #2108): ruby rear swatch atlas auto-fallback picks interior of ruby swatch & binds LAMPS_REAR.
  const lampTail = grid('lamp_tail', 16, 16, (u, v) => [-2.25, 0.55 + 0.20 * v, -0.75 + 1.50 * u], {
    basePng: patternPng(32, 32, (u, v) => (u >= 0.5 && u <= 0.875 && v >= 0.25 && v <= 0.75) ? [245, 16, 12, 255] : [18, 18, 22, 255]),
    maskPng: patternPng(32, 32, (u, v) => [0, 0, (u >= 0.5 && u <= 0.875 && v >= 0.25 && v <= 0.75) ? 255 : 0, 0]),
    materialPng: patternPng(32, 32, () => [0, 40, 20, 200]),
  })
  const tailCoverL = { ...grid('pane_lamp_tail_left', 4, 4, (u, v) => [-2.28, 0.55 + 0.20 * v, -0.75 + 0.45 * u]), blend: true }
  const tailCoverR = { ...grid('pane_lamp_tail_right', 4, 4, (u, v) => [-2.28, 0.55 + 0.20 * v, 0.30 + 0.45 * u]), blend: true }
  const dualPack = decodeHuskPack(packHusk(readGlbParts(glb([...nodes, lampHead, lampHeadLod, coverL, coverR, lampTail, tailCoverL, tailCoverR])), manifest))
  const tailL1 = dualPack.levels[1].parts.find((p) => p.name === 'lamp_tail')
  assert.ok(tailL1 && tailL1.triangles > 0, 'combined front+rear pack builds lamp_tail L1 proxy from pane_lamp_tail_*')
  assert.ok(Math.abs(tailL1.vertex[6] - 0.6875) < 0.08 && Math.abs(tailL1.vertex[7] - 0.5) < 0.08, `lamp_tail proxy UV (${tailL1.vertex[6].toFixed(3)},${tailL1.vertex[7].toFixed(3)}) lands at ruby swatch interior`)
  assert.equal(dualPack.levels[1].parts.some((p) => lampCover(p.name)), false, 'combined front+rear pack drops both front and rear covers at L1')
  // Disconnected bright swatches separated by a dark gap must pick an interior texel of one swatch, NEVER a border texel (#2012 re-review).
  const splitTail = grid('lamp_tail', 12, 12, (u, v) => [-2.25, 0.55 + 0.20 * v, -0.75 + 1.50 * u], {
    basePng: patternPng(32, 32, (u, v) => {
      const px = Math.floor(u * 32), py = Math.floor(v * 32)
      const inSwatch = py < 8 && (px < 8 || (px >= 16 && px < 24))
      return inSwatch ? [245, 16, 12, 255] : [16, 16, 20, 255]
    }),
    maskPng: patternPng(32, 32, (u, v) => {
      const px = Math.floor(u * 32), py = Math.floor(v * 32)
      const inSwatch = py < 8 && (px < 8 || (px >= 16 && px < 24))
      return [0, 0, inSwatch ? 255 : 0, 0]
    }),
    materialPng: patternPng(32, 32, () => [0, 40, 20, 200]),
  })
  const splitPack = decodeHuskPack(packHusk(readGlbParts(glb([...nodes, splitTail, tailCoverL, tailCoverR])), manifest))
  const splitL1 = splitPack.levels[1].parts.find((p) => p.name === 'lamp_tail')
  const sx = splitL1.vertex[6] * 32, sy = splitL1.vertex[7] * 32
  const inLeftInterior = sx >= 2.5 && sx <= 5.5 && sy >= 2.5 && sy <= 5.5
  const inRightInterior = sx >= 18.5 && sx <= 21.5 && sy >= 2.5 && sy <= 5.5
  assert.ok(inLeftInterior || inRightInterior, `disconnected swatches pick interior texel (${sx.toFixed(1)},${sy.toFixed(1)}), never border`)

  // Blocker 3: husk-read.mjs round-trips cleanly alongside #2007 distance maps (`edges: 'distance'`) and #2049 `exhaustTips`.
  const syn = syntheticCar()
  const coverD = (inside) => Math.round(255 * Math.min(1, Math.max(0, 0.5 + inside / 5)))
  const discD = (u, v, x, y, r) => coverD((r - Math.hypot(u - x, v - y)) * 128)
  const distOutside = grid('outside', 40, 40, (u, v) => [-2.3 + 4.6 * u, 0.5 + 0.5 * Math.sin(v * Math.PI), -LIP + 2 * LIP * v], {
    basePng: png(4, 4, [200, 200, 200, 255]),
    maskPng: patternPng(128, 128, (u, v) => [discD(u, v, 0.5, 0.7, 0.15), 0, discD(u, v, 0.1, 0.5, 0.05), 0]),
    materialPng: patternPng(128, 128, (u) => [coverD((0.6 - u) * 128), 90, 30, 200]),
    maskEdges: 'distance', materialEdges: 'distance',
  })
  const hwRear = {
    name: 'hardware_rear',
    positions: Float32Array.from([-2.2, 0.2, -0.5, -2.2, 0.2, 0.5, -2.2, 0.35, 0.5]),
    normals: Float32Array.from([-1, 0, 0, -1, 0, 0, -1, 0, 0]),
    indices: Uint32Array.from([0, 1, 2]),
    uvs: Float32Array.from([0.25, 0.25, 0.75, 0.25, 0.25, 0.75]),
    basePng: png(2, 2, [214, 218, 224, 255]),
    materialPng: png(2, 2, [0, 42, 255, 255]),
  }
  const combinedManifest = { ...structuredClone(syn.manifest), exhaust_tips: [{ centre_mm: [-2200, 120, -500] }, { centre_mm: [-2200, 120, 500] }] }
  const combined = decodeHuskPack(packHusk(readGlbParts(glb([distOutside, ...syn.nodes.slice(1), hwRear, lampHead, lampHeadLod, coverL, coverR])), combinedManifest))
  assert.equal(combined.parts.find((p) => p.name === 'outside').edges, 'distance', '#2007 distance-field edges flag preserved')
  assert.equal(combined.parts.find((p) => p.name === 'lamp_head').edges, undefined, 'swatch-atlas lamp_head stays hard-texel')
  assert.equal(combined.header.exhaustTips?.length, 2, '#2049 exhaustTips preserved alongside recessed headlamp')
  assert.ok(combined.header.lamps.head?.every(Boolean), 'head lamp centres come from lamp_head when outside mask G is cleared')
  const plan0 = huskDrawPlan(combined.header, 0)
  assert.equal(plan0.draws.find((d) => d.parts.includes('outside')).edges, true, 'outside draws with distance-field edges')
  assert.equal(plan0.draws.find((d) => d.parts.includes('lamp_head')).edges, false, 'lamp_head draws with swatch texels')
  const headlampSrc = readFileSync(join(here, 'sf/assemble/headlamp.py'), 'utf8')
  assert.match(headlampSrc, /'pad_mm':\s*2\.0\b/, 'headlamp.py aligns its 2 mm lens border pad with #2007 distance maps')
  assert.match(headlampSrc, /'proxy':\s*\(/, 'headlamp.py defines the flush LOD1+ emissive proxy swatch')
  assert.match(headlampSrc, /'lodFallbackFor':\s*'lamp_head'/, 'headlamp.py emits the lamp_head_lod fallback node')
  // Behavioral Python check on headlamp.py repaint_distance_field + rear-lamp coexistence (#2012 review).
  const pyBin = [process.env.VW_ASSEMBLE_PYTHON, join(process.env.HOME || '', '.village/engine/assemble/venv/bin/python'), 'python3'].find((p) => p && (p === 'python3' || existsSync(p)))
  if (pyBin) {
    const pyCheck = spawnSync(pyBin, ['-c', `
import sys, types, numpy as np
sys.modules['bpy'] = types.ModuleType('bpy')
mu = types.ModuleType('mathutils'); mu.Vector = object
mub = types.ModuleType('mathutils.bvhtree'); mub.BVHTree = object
mug = types.ModuleType('mathutils.geometry'); mug.delaunay_2d_cdt = object
sys.modules.update({'mathutils': mu, 'mathutils.bvhtree': mub, 'mathutils.geometry': mug})
sys.path.insert(0, ${JSON.stringify(join(here, 'sf/assemble'))})
import headlamp as H
m = np.zeros((16, 16, 4), np.uint8)
m[:, :8, 0] = 255; m[:, :8, 1:] = [90, 0, 255]
m[:, 8:10, 0] = 40; m[:, 8:10, 1:] = [20, 0, 255]
m[:, 10:, 0] = 0; m[:, 10:, 1:] = [160, 0, 30]
paint = m[..., 0] > 200
fix = np.zeros((16, 16), bool); fix[:, 8:10] = True
out = H.repaint_distance_field(m, paint, fix, texel_mm=8.0)
assert (out[:, 10:, 0] == 0).all(), f'unrelated dark texel modified: {out[0, 10:, 0]}'
# At texel_mm=8.0, 1-texel-deep boundary inside fix has signed_mm = 0.5*8 = 4 mm -> (0.5 + 4/32)*255 = 159 (not 4mm/px hardcoded 144).
assert int(out[0, 9, 0]) == round((0.5 + 4.0 / 32.0) * 255.0), f'expected physical mm/32 encoding 159, got {out[0, 9, 0]}'
assert int(out[0, 8, 0]) == round((0.5 + 12.0 / 32.0) * 255.0), f'expected physical mm/32 encoding 223, got {out[0, 8, 0]}'
assert H.has_front_recessed_nodes([{'name': 'outside'}, {'name': 'lamp_tail'}, {'name': 'pane_lamp_tail_left'}, {'name': 'pane_lamp_tail_right'}]) is False
assert H.has_front_recessed_nodes([{'name': 'outside'}, {'name': 'pane_lamp_left'}]) is True
print('headlamp_behavioral_ok')
`], { encoding: 'utf8' })
    assert.equal(pyCheck.status, 0, `headlamp.py behavioral check failed: ${pyCheck.stderr || pyCheck.stdout}`)
  }
  ok(`recessed headlamps (#2096): phone outside ${phoneOutside.triangles} tris (>= 40k), lamp_head ${deskLamp0.triangles}/${phoneLamp1.triangles} tris (<= 1800/800), LOD1+ emissive proxy & #2007/#2049 round-trip`)
}

// Use the actual steering hub, including the bevel coincident with its face.
{
  const { nodes, manifest } = syntheticCar()
  const { parts } = furnish({
    eye: [0, 1.15, -0.41], sy: 0.47, before: 0, fronts: [[0, 0.47, -0.41], [0, 0.47, 0.41]], rears: [],
    floorY: 0.14, belt: 0.86, middle: 0, sides: [0.85, 0.85], xBack: -0.92, foot: [1, 0.89], xf: 0.8, top0: 0.83,
  })
  // Moving door backing cards must carry interior cap vertices with consistent outward winding (#1970).
  const cards = parts.filter(p => p.slot === 'card' && p.door)
  assert.equal(cards.length, 2, 'furnish emits two moving door backing cards')
  for (const card of cards) {
    assert.ok(card.P.length > 48 && card.T.length > 60, `door backing card carries subdivided caps (${card.P.length} verts, ${card.T.length} tris)`)
    const centre = [0, 1, 2].map(k => card.P.reduce((s, p) => s + p[k], 0) / card.P.length)
    let capTris = 0
    for (const [i0, i1, i2] of card.T) {
      const a = card.P[i0], b = card.P[i1], c = card.P[i2]
      const nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1])
      const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2])
      const nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
      if (Math.abs(nz) <= Math.hypot(nx, ny) * 2) continue
      const zMid = (a[2] + b[2] + c[2]) / 3
      assert.ok(nz * (zMid - centre[2]) > 0, 'door backing cap triangle faces outward')
      capTris++
    }
    assert.equal(capTris, 28, 'each door backing card has 28 subdivided cap triangles')
  }
  const swatch = name => {
    const i = Object.keys(leather).indexOf(name)
    return [(i % 4 + 0.5) / 8, (Math.floor(i / 4) + 0.5) / 4]
  }
  const verts = [], uv = []
  for (const { P, T, slot, badgeUV } of parts) for (const tri of T) for (const i of tri) {
    verts.push(...P[i])
    const face = badgeUV?.[i]
    uv.push(...(face ? [(1 + face[0]) / 2, face[1]] : swatch(slot)))
  }
  const upholstery = ['seat', 'bolster', 'insert'].map(swatch)
  nodes[1] = mesh('cabin', verts, { uvs: Float32Array.from(uv), basePng: nodes[1].basePng, extras: { wheelBadgeFaces: 6, upholstery } })
  const read = readGlbParts(glb(nodes))
  for (const variant of ['desktop', 'phone']) {
    for (const level of decodeHuskPack(packHusk(read, manifest, { variant })).levels) {
      const cabin = level.parts.find(p => p.name === 'cabin')
      if (level.level >= 2) { assert.ok(!cabin); continue }
      const { index, vertex } = cabin
      const tags = new Set()
      let face = 0
      for (let i = 0; i < index.length; i += 3) {
        const kinds = Array.from(index.subarray(i, i + 3), j => vertex[j * 9 + 6] > 0.5 ? 'hub' : vertex[j * 9 + 8])
        assert.equal(new Set(kinds).size, 1, 'no triangle smears the badge or mixes swatches')
        if (kinds[0] === 'hub') face++
        else tags.add(kinds[0])
      }
      assert.equal(face, 6, variant + ' keeps the six triangles of the badge face')
      assert.deepEqual(tags, new Set([2, 4, 5, 6]))
    }
  }
  const cabin = read.find(p => p.name === 'cabin')
  const original = cabin.extras.upholstery
  cabin.extras.upholstery = [original[0], original[1], [0.1, 0.1]]
  assert.throws(() => packHusk(read, manifest), /Missing cabin upholstery swatch/)
  cabin.extras.upholstery = [original[0], original[0], original[2]]
  assert.throws(() => packHusk(read, manifest), /Duplicate cabin upholstery swatch/)
  cabin.extras.upholstery = original
  cabin.uvs[cabin.uvs.findIndex((x, i) => i % 2 === 0 && x > 0.5)] = 0
  assert.throws(() => packHusk(read, manifest), /steering badge crosses/, 'mixed hub and bevel triangles fail packing')
  ok('branded wheel face and all three upholstery panels survive desktop and phone reduction')
}

// The door mirrors project beyond the beltline, but the solid pillars behind them stay on the body.
{
  const triangles = [-40, -33, 33, 40].flatMap(z => [[20, 36], [23, 36], [22, 38]].flatMap(
    ([x, y]) => [x, y, z, 0, 0, Math.sign(z), 0, 0, 0]))
  const outside = { name: 'outside', kind: 'paint', vertex: Float32Array.from(triangles), index: Uint32Array.from({ length: 12 }, (_, i) => i) }
  const cabin = { ...outside, name: 'cabin', kind: 'cabin' }
  const entry = { rear: -150, front: 750, bottom: 200, belt: 800, top: 1300, halfWidth: 900 }
  const { labels } = bindParts([outside, cabin], new Map(), { lengthMm: 4600, entry })
  for (const cut of [true, false]) {
    const part = bindLevelPart(labels, outside, true, { includeAnim: true, cut })
    const groups = new Array(12)
    for (const [, , group, start, count] of part.animRanges) {
      for (const id of part.index.subarray(start, start + count)) groups[id] = group
    }
    assert.deepEqual(groups, [1, 1, 1, 0, 0, 0, 0, 0, 0, 2, 2, 2], 'each mirror follows its door, both pillars stay fixed')
  }
  // A continuous mirror stem crosses both bends of the height limit. At y=37
  // the moving portion starts at |z|=36+(37-32.5)/3, on either side.
  for (const side of [-1, 1]) {
    const vertex = Float32Array.from([[20, 33], [24, 33], [22, 41]].flatMap(
      ([x, z]) => [x, 37, z * side, 0, 1, 0, 0, 0, 0]))
    const stem = { ...outside, vertex, index: Uint32Array.of(0, 1, 2) }
    const fitted = bindParts([stem, cabin], new Map(), { lengthMm: 4600, entry })
    const part = bindLevelPart(fitted.labels, stem, true, { includeAnim: true, cut: true })
    const moving = []
    for (const [, , group, start, count] of part.animRanges) {
      if (group) assert.equal(group, side < 0 ? 1 : 2)
      for (const id of part.index.subarray(start, start + count)) {
        const z = side * part.vertex[id * 9 + 2]
        if (group) moving.push(z)
        else assert.ok(z <= 37.501, 'no outside stem left behind')
      }
    }
    assert.equal(Math.min(...moving), 37.5, 'no fixed pillar on the swinging mirror')
  }
}
// One large face crosses both segments of a measured A pillar. The upper
// edge recedes toward the back, and neither half of the split may lose area.
{
  const entry = { rear: -150, front: 750, bottom: 200, belt: 800, top: 1300, halfWidth: 900,
    hinge: [780, 675, 904], profile: [[200, -150, 750], [800, -150, 750], [1300, -150, 0]] }
  const vertex = Float32Array.from([-1, 1].flatMap(side => [[0, 22], [30, 22], [27, 52]].flatMap(
    ([x, y]) => [x, y, 34 * side, 0, 0, side, x / 30, y / 52, 0])))
  const mesh = { name: 'outside', kind: 'paint', vertex, index: Uint32Array.of(0, 1, 2, 3, 4, 5) }
  const bind = e => bindParts([mesh, { ...mesh, name: 'cabin', kind: 'cabin' }], new Map(), { lengthMm: 4600, entry: e })
  const { labels, doors } = bind(entry)
  assert.deepEqual(doors.fl.hinge, [31.2, 27, -36.16])
  assert.deepEqual(doors.fr.hinge, [31.2, 27, 36.16])
  for (const original of [true, false]) {
    const cut = bindLevelPart(labels, mesh, original, { includeAnim: true, cut: true })
    let area = 0
    const groups = new Set()
    for (const [, , group, start, count] of cut.animRanges) {
      groups.add(group)
      for (let i = start; i < start + count; i += 3) {
        const [a, b, c] = Array.from(cut.index.slice(i, i + 3), v => cut.vertex.subarray(v * 9, v * 9 + 3))
        area += Math.abs((b[0]-a[0])*(c[1]-a[1]) - (c[0]-a[0])*(b[1]-a[1])) / 2
        if (group) for (const [x, y, z] of [a, b, c]) {
          assert.equal(group, z < 0 ? 1 : 2)
          assert.ok(x <= 30 - 1.5 * Math.max(0, y - 32) + 1e-4, 'the A pillar stays put')
        }
      }
    }
    assert.deepEqual(groups, new Set([0, 1, 2]))
    assert.ok(Math.abs(area - 900) < 0.001, 'the cut neither loses nor doubles skin')
  }
  assert.throws(() => bind({ ...entry, profile: entry.profile.toReversed() }), /profile/)
  assert.throws(() => bind({ ...entry, hinge: [780, 675, -904] }), /hinge/)
}
// ── Front door animation ranges from cabin node.extras.entry (#1409) ──
{
  // 1. Legacy pack without cabin extras.entry emits no doors metadata and no animRanges.
  const legacy = bigCar({ panes: false })
  legacy.nodes[0].normals = legacy.nodes[0].normals.map((v) => -v)
  const legacyPack = decodeHuskPack(packHusk(readGlbParts(glb(legacy.nodes)), legacy.manifest))
  assert.equal(legacyPack.header.doors, undefined, 'legacy pack without extras.entry has no header.doors')
  for (const L of legacyPack.levels) {
    for (const p of L.parts) assert.equal(p.animRanges, undefined, `legacy L${L.level} ${p.name} has no animRanges`)
  }

  // 2. Uncut mask-glass factory car with cabin extras.entry: exterior skin, upper fitted trim, front-left mask glass,
  // and exact cabin left door card triangles separate cleanly into animRanges while preserving every damage label.
  const { nodes, manifest } = bigCar({ panes: false })
  const glassAt = (u, v) => u > 0.15 && u < 0.3 && [[-0.06, 0.06], [0.94, 1.06], [0.44, 0.56], [0.18, 0.32], [0.68, 0.82]].some(([a, z]) => v > a && v < z)
  nodes[0].normals = nodes[0].normals.map((v) => -v)
  nodes[0].maskPng = patternPng(256, 256, (u, v) => (glassAt(u, v) ? [255, 0, 0, 0] : [0, 0, 0, 0]))
  // Build a cabin with distinct static seats/dash + left door card + right door card triangle slices.
  const cabinStatic = grid('cabin', 16, 16, (u, v) => [-0.4 + 0.8 * u, 0.35 + 0.45 * v, -0.3 + 0.6 * v], { basePng: png(2, 2, [80, 60, 45, 255]) })
  const cardL = grid('cardL', 6, 6, (u, v) => [-0.3 + 0.9 * u, 0.25 + 0.55 * v, -0.82], { basePng: png(2, 2, [80, 60, 45, 255]) })
  const cardR = grid('cardR', 6, 6, (u, v) => [-0.3 + 0.9 * u, 0.25 + 0.55 * v, 0.82], { basePng: png(2, 2, [80, 60, 45, 255]) })
  const concatMesh = (parts) => {
    const vCount = parts.reduce((a, p) => a + p.positions.length / 3, 0)
    const iCount = parts.reduce((a, p) => a + p.indices.length, 0)
    const positions = new Float32Array(vCount * 3), normals = new Float32Array(vCount * 3), uvs = new Float32Array(vCount * 2), indices = new Uint32Array(iCount)
    let vo = 0, io = 0
    for (const p of parts) {
      positions.set(p.positions, vo * 3); normals.set(p.normals, vo * 3); uvs.set(p.uvs, vo * 2)
      for (let k = 0; k < p.indices.length; k++) indices[io + k] = p.indices[k] + vo
      vo += p.positions.length / 3; io += p.indices.length
    }
    return { name: 'cabin', positions, normals, uvs, indices, basePng: parts[0].basePng }
  }
  const staticTris = cabinStatic.indices.length / 3
  const leftTris = cardL.indices.length / 3
  const rightTris = cardR.indices.length / 3
  // An artist's jamb and the door return can touch along the entire seam.
  // The material swatch identifies the original strip after reduction.
  const strips = [0, 1, 2].map(group => {
    const strip = grid('strip', 44, 36, (u, v) => [u * 0.94, v * 0.08 + 0.96, group === 2 ? 0.68 : -0.68], { basePng: cabinStatic.basePng })
    strip.uvs.fill((group + 1) / 8)
    return strip
  })
  const count = strips[0].indices.length / 3
  const seam = { ...concatMesh(strips), extras: { entry: {
    rear: -350, front: 750, bottom: 180, belt: 720, top: 1320, halfWidth: 860, left: [count, count], right: [count * 2, count],
  } } }
  const small = syntheticCar()
  small.nodes[1] = seam
  const fitted = decodeHuskPack(packHusk(readGlbParts(glb(small.nodes)), small.manifest))
  for (const level of fitted.levels.slice(0, 2)) {
    const { animRanges, index, vertex } = level.parts.find(p => p.name === 'cabin')
    assert.deepEqual(animRanges.map(r => r[2]), [0, 1, 2], 'each door and fixed jamb survive reduction')
    for (const [, , group, first, size] of animRanges) {
      for (const v of index.subarray(first, first + size)) {
        assert.equal(vertex[v * 9 + 6], (group + 1) / 8, `L${level.level} cabin trim must stay on its original hinge`)
      }
    }
  }
  // Cabin mm coordinates: bigCar's outside runs x [-2.3, 2.3] (4600 mm), y [0, 1.38] (1380 mm from shell min), z [-0.92, 0.92].
  // Note: left side mask glass runs across x ~[-0.5, 0.5], so setting rear=-350..front=750 splits front door glass from rear-left glass!
  const entryMm = {
    rear: -350, front: 750, bottom: 180, belt: 720, top: 1320, halfWidth: 860,
    left: [staticTris, leftTris], right: [staticTris + leftTris, rightTris],
  }
  nodes[1] = { ...concatMesh([cabinStatic, cardL, cardR]), extras: { entry: entryMm } }

  const read = readGlbParts(glb(nodes))
  assert.deepEqual(read[1].extras?.entry, entryMm, 'readGlbParts preserves cabin node.extras.entry')
  const packBytes = packHusk(read, manifest)
  const pack = decodeHuskPack(packBytes)
  assert.deepEqual(bindingFaults(pack, { panes: 4, glass: { coverage: 0.9, purity: 0.9 } }), [], 'entry-equipped pack keeps all damage binding invariants')
  // Door clipping happens after reduction. A detailed sloping outline can
  // otherwise exceed the combined body budget, especially on the phone.
  const profile = Array.from({ length: 32 }, (_, i) => {
    const t = i / 31
    return [180 + 1140 * t, -350 + 100 * t * (1 - t), 750 - 540 * t ** 4]
  })
  const shaped = read.map(p => p.name === 'cabin' ? { ...p, extras: { entry: { ...entryMm, profile } } } : p)
  const cut = decodeHuskPack(packHusk(shaped, manifest))
  assert.deepEqual(levelFaults(cut), [], 'the finished cuts fit every level')
  assert.deepEqual(bindingFaults(cut, { panes: 4 }), [], 'cut panels and windows still detach as connected sheets')
  checkEntry(cut.header)

  // Header door metadata converted from cabin mm to pack fine cells (25 mm), subtracting groundMm on y.
  assert.ok(pack.header.doors?.fl, 'header.doors.fl emitted when cabin carries extras.entry')
  assert.ok(pack.header.doors.fr?.hinge[2] > 0, 'passenger hinge sits on the right skin')
  const { hinge, aperture } = pack.header.doors.fl
  const expectedFront = entryMm.front / 25
  const expectedBottom = (entryMm.bottom - pack.header.groundMm) / 25
  const expectedTop = (entryMm.top - pack.header.groundMm) / 25
  assert.ok(Math.abs(aperture[1] - expectedFront) < 0.05, 'aperture front converted to fine cells')
  assert.ok(Math.abs(aperture[2] - expectedBottom) < 0.05, 'aperture bottom subtracts groundMm before dividing by 25')
  assert.ok(Math.abs(aperture[4] - expectedTop) < 0.05, 'aperture top subtracts groundMm before dividing by 25')
  assert.ok(Math.abs(hinge[0] - expectedFront) < 0.01, `hinge x (${hinge[0]}) lies on front door seam (${expectedFront})`)
  assert.ok(Math.abs(hinge[1] - 0.5 * (expectedBottom + expectedTop)) < 0.05, 'hinge y centred vertically in aperture')
  assert.ok(hinge[2] <= -entryMm.halfWidth / 25 + 1e-2, `hinge z (${hinge[2]}) sits on outer left door skin`)

  // The animation uses the same door hinge and two distinct surfaces.
  // The inner card of this fixture is a vertical plane at z = -820 mm.
  const entrySections = readContainer(packBytes.buffer, HUSK_MAGIC)
  const grips = huskDriverDoor(pack.header.doors.fl, huskDrawPlan(pack.header), entrySections.section)
  assert.deepEqual(grips.hinge, hinge.map(v => v / 4))
  assert.ok(Math.abs(grips.length - 11) < 0.01)
  assert.ok(Math.abs(grips.hinge[2] + grips.inner[1] + 8.2) < 0.01, 'inner palm hits the fitted door trim')
  // The 720 mm belt puts the ray below the glass. Intersect bigCar's
  // ellipsoid independently so a fallback to hinge depth fails the test.
  const xMm = entryMm.front - 0.91 * (entryMm.front - entryMm.rear)
  const yMm = entryMm.belt - 0.08 * (entryMm.belt - entryMm.bottom)
  const outsideZ = -9.2 * Math.sqrt(1 - (xMm / 2300) ** 2 - ((yMm - 500) / 500) ** 2)
  assert.ok(Math.abs(grips.hinge[2] - outsideZ) > 0.4)
  assert.ok(Math.abs(grips.hinge[2] + grips.outer[1] - outsideZ) < 0.05, 'outer palm hits the ellipsoid within 5 mm')
  assert.ok(grips.outer[0] > grips.inner[0], 'outside reach is closer to the rear seam')
  const rightGrips = huskDriverDoor(pack.header.doors.fr, huskDrawPlan(pack.header), entrySections.section, 'fr')
  assert.ok(Math.abs(rightGrips.hinge[2] - rightGrips.inner[1] - 8.2) < 0.01, 'right inner palm hits the passenger trim')
  assert.ok(Math.abs(rightGrips.hinge[2] - rightGrips.outer[1] + outsideZ) < 0.05, 'right outer palm hits the skin')
  // The near levels use an exact cut. Shadow levels use the transferred labels.
  const l0Out = pack.levels[0].parts.find((p) => p.name === 'outside')
  const l0Cab = pack.levels[0].parts.find((p) => p.name === 'cabin')
  assert.ok(Array.isArray(l0Out.animRanges) && l0Out.animRanges.length > 0, 'L0 outside has animRanges')
  assert.ok(Array.isArray(l0Cab.animRanges) && l0Cab.animRanges.length === 3, 'L0 cabin splits static trim and both door cards')
  assert.equal(l0Cab.animRanges.find(r => r[2] === 2)[4], rightTris * 3, 'passenger card leaves with its door')
  const l0CabDoorIdx = l0Cab.animRanges.filter((r) => r[2] === 1).reduce((a, r) => a + r[4], 0)
  assert.equal(l0CabDoorIdx, leftTris * 3, 'L0 cabin door animRange holds exact entry.left triangle count')
  assert.ok(l0Cab.animRanges.every((r) => r[0] === 10), 'L0 cabin animRanges keep part === COCKPIT')

  // Outside L0 has door metal (DOOR_FL, anim=1), door fitted trim/body (BODY, anim=1), AND front-left mask glass (GLASS_FIXED, left pane, anim=1).
  const leftPaneIds = new Set(pack.header.bindings.panes.filter((p) => p.zone === 2).map((p) => p.id))
  const outDoorMetal = l0Out.animRanges.filter((r) => r[2] === 1 && r[1] < 0).reduce((a, r) => a + r[4], 0)
  const outDoorGlass = l0Out.animRanges.filter((r) => r[2] === 1 && r[1] >= 0).reduce((a, r) => a + r[4], 0)
  const outBodyGlass = l0Out.animRanges.filter((r) => r[2] === 0 && r[1] >= 0).reduce((a, r) => a + r[4], 0)
  assert.ok(outDoorMetal > 0, 'L0 outside animRanges include exterior door skin & trim')
  assert.ok(outDoorGlass > 0, 'L0 outside animRanges include front-left mask glass')
  assert.ok(outBodyGlass > 0, 'L0 outside keeps fixed windshield and rear glass static')
  assert.ok(l0Out.animRanges.filter((r) => r[2] === 1 && r[1] >= 0).every((r) => leftPaneIds.has(r[1])), 'only left-zone mask glass moves with driver door')

  for (const level of pack.levels.filter(l => l.level <= 1)) {
    const shell = level.parts.find(p => p.name === 'outside')
    assert.ok(shell.animRanges.some(r => r[2] === 2 && r[1] < 0), 'right door skin moves')
    assert.ok(shell.animRanges.some(r => r[2] === 2 && r[1] >= 0), 'right door glass moves')
    for (const [, pane, anim, start, count] of shell.animRanges) {
      if (anim && pane >= 0) assert.equal(pack.header.bindings.panes[pane].zone, anim === 1 ? 2 : 3)
      if (!anim) continue
      for (const id of shell.index.subarray(start, start + count)) {
        const [x, y, z, nx, ny, nz] = shell.vertex.subarray(id * 9, id * 9 + 6)
        assert.ok(x >= aperture[0] - 0.01 && x <= aperture[1] + 0.01 && (anim === 1 ? z < 0 : z > 0) &&
          y >= aperture[2] - 0.01 && y <= (pane >= 0 ? aperture[4] + 2.01 : aperture[3] + 0.51),
          'no spikes or roof metal on the hinged cut')
        assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-4, 'unit normal at cut')
      }
    }
  }
  // animRanges tile the index buffer identically to ranges.
  for (const part of [l0Out, l0Cab]) {
    let at = 0
    for (const [, , , first, count] of part.animRanges) {
      assert.equal(first, at, `${part.name} animRanges contiguous`)
      at += count
    }
    assert.equal(at, part.indexCount, `${part.name} animRanges cover whole index buffer`)
  }
  for (const L of pack.levels.filter((x) => x.level >= 4)) {
    for (const p of L.parts) assert.equal(p.animRanges, undefined, `L${L.level} ${p.name} omits animRanges`)
  }

  // huskDrawPlan splits mask glass into see-through `glass:mask` while preserving `anim` tags at L0 and carrying them in the reduced shadow shells.
  const plan0 = huskDrawPlan(pack.header, 0)
  const glassDraw0 = plan0.draws.find((d) => d.key === 'glass:mask')
  assert.ok(glassDraw0 && glassDraw0.glass, 'L0 huskDrawPlan splits mask glass into glass:mask draw')
  assert.ok(glassDraw0.ranges.some((r) => r.anim === 1) && glassDraw0.ranges.some((r) => r.anim === 0), 'glass:mask preserves both animated driver glass and static glass')
  const plan2 = huskDrawPlan(pack.header, 2)
  assert.ok(plan2.draws.some(d => d.ranges.some(r => r.anim === 1)), 'near shadow shell moves with the door')
  assert.ok(pack.levels.find(l => l.level === 3).parts.find(p => p.name === 'outside').animRanges.some(r => r[2] === 1), 'far shadow shell moves with the door')

  // Phone pack (L1..L4) keeps header.doors and L1 animRanges.
  const phoneBytes = packHusk(read, manifest, { variant: 'phone' })
  const phoneDoorPack = decodeHuskPack(phoneBytes)
  const phoneGrips = huskDriverDoor(phoneDoorPack.header.doors.fl, huskDrawPlan(phoneDoorPack.header, 1),
    readContainer(phoneBytes, HUSK_MAGIC).section)
  assert.deepEqual(phoneGrips.hinge, grips.hinge)
  assert.ok(Math.abs(phoneGrips.hinge[2] + phoneGrips.inner[1] + 8.2) < 0.01, 'phone palm hits the same inner trim')
  assert.ok(Math.abs(phoneGrips.hinge[2] + phoneGrips.outer[1] - outsideZ) < 0.05, 'phone palm hits the ellipsoid within 5 mm')
  const scratch = mkdtempSync(join(tmpdir(), 'factory-library-'))
  try {
    const dir = join(scratch, 'tourer'), lib = join(scratch, 'cars')
    mkdirSync(dir)
    mkdirSync(lib)
    writeFileSync(join(lib, 'index.json'), JSON.stringify({ version: 1, cars: [] }))
    writeFileSync(join(dir, 'car-meta.json'), JSON.stringify({ id: 'tourer', title: 'Tourer' }))
    const cells = 46 * 14 * 18, foot = { at: [9, 3.3, 2], reach: 5.5 }
    const tourer = { coreFrom: 'mesh', kind: 'car', size: [46, 14, 18], body: { ...encodeCoarseRuns(new Uint16Array(cells).fill(652)), roles: [] },
      variants: [], motor: { front: 0, feet: [foot], mass: { mass: 1500 } }, eye: [20, 10, 5], seats: [[20, 5, 5]] }
    writeFileSync(join(dir, 'tourer.json'), JSON.stringify(tourer))
    writeFileSync(join(dir, 'tourer.bin'), packBytes)
    assert.throws(() => addFactoryCar(lib, scratch, 'tourer'), /tourer.phone.bin/)
    assert.throws(() => checkEntry(legacyPack.header), /Missing driver door/)
    const missingRight = structuredClone(pack.header)
    delete missingRight.doors.fr
    assert.throws(() => checkEntry(missingRight), /passenger/)
    for (const l of phoneDoorPack.header.levels.filter(l => l.level <= 3)) {
      const broken = structuredClone(phoneDoorPack.header)
      const outside = broken.levels.find(part => part.level === l.level).parts.find(p => p.name === 'outside')
      outside.animRanges = outside.animRanges.filter(r => r[2] !== 2 || (l.level === 1 && r[1] < 0))
      assert.throws(() => checkEntry(broken), /passenger/, 'reject missing passenger glass or shadow')
    }
    const shutShadow = structuredClone(phoneDoorPack.header)
    delete shutShadow.levels.find(l => l.level === 2).parts.find(p => p.name === 'outside').animRanges
    assert.throws(() => checkEntry(shutShadow), /shadow mesh/)
    writeFileSync(join(dir, 'tourer.phone.bin'), phoneBytes)
    for (let i = 0; i < 2; i++) addFactoryCar(lib, scratch, 'tourer')
    const listing = JSON.parse(readFileSync(join(lib, 'index.json')))
    assert.deepEqual(listing.cars.map(c => c.id), ['tourer'])
    const saved = JSON.parse(readFileSync(join(lib, 'tourer.json')))
    const assets = factoryAssets(lib, 'tourer', saved)
    assert.throws(() => factoryAssets(lib, 'tourer', { husk: { ...saved.husk, wheel: {} } }), /Invalid wheel/)
    assert.deepEqual(assets.map(a => a.name), ['tourer.bin', 'tourer.phone.bin'])
    for (const asset of assets) checkEntry(inspectHuskPackFile(asset.name, readFileSync(asset.file)).header)
    const kept = decodeCoarseRuns(saved.body, cells)
    assert.ok(kept.subarray(0, 46 * 18).every((k) => k === 0) && kept.subarray(46 * 18).every((k) => k === 652), 'only the row on the road is emptied')

    // A bus on its route keeps its motorless record, and takes the mesh and a driving core beside it. It needs no front doors.
    const closed = [['bus.bin', packBytes], ['bus.phone.bin', phoneBytes]]
    mkdirSync(join(scratch, 'bus'))
    for (const [name, bytes] of closed) writeFileSync(join(scratch, 'bus', name), bytes)
    writeFileSync(join(scratch, 'bus', 'car-meta.json'), JSON.stringify({ id: 'bus', title: 'City bus' }))
    writeFileSync(join(scratch, 'bus', 'bus.json'), JSON.stringify({ ...tourer, kind: 'bus' }))
    const route = { name: 'city bus', kind: 'bus', size: [120, 30, 25], looks: [{ per: 8 }], variants: [{ name: 'red' }] }
    writeFileSync(join(lib, 'bus.json'), JSON.stringify(route))
    listing.cars.push({ id: 'bus' })
    writeFileSync(join(lib, 'index.json'), JSON.stringify(listing))
    addFactoryCar(lib, scratch, 'bus')
    const bus = JSON.parse(readFileSync(join(lib, 'bus.json')))
    assert.equal(bus.motor, undefined, 'a motor would take the bus off its route')
    assert.deepEqual([bus.name, bus.size, bus.looks], [route.name, route.size, route.looks])
    assert.deepEqual([bus.drive.size, bus.drive.motor.front, bus.drive.husk], [tourer.size, 0, undefined])
    assert.match(bus.husk.desktop.url, /^[a-f0-9]{64}\.bin$/)
    writeFileSync(join(scratch, 'bus', 'bus.json'), JSON.stringify({ ...tourer, kind: 'car' }))
    assert.throws(() => addFactoryCar(lib, scratch, 'bus'), /is a bus in the release, not a car/)
    ok('one reviewed car keeps its core, mobile and desktop door ranges in the release library')
  } finally { rmSync(scratch, { recursive: true, force: true }) }
  assert.ok(phoneDoorPack.header.doors?.fl, 'phone variant retains header.doors.fl')
  assert.ok(phoneDoorPack.levels[0].parts.find((p) => p.name === 'outside').animRanges?.some((r) => r[2] === 1), 'phone L1 outside carries door animRanges')

  // 3. Cut-pane route (`pane_left_front_door` + `pane_windscreen` + `pane_right_front_door`) with cabin entry.
  const { nodes: cutNodes, manifest: cutMan } = syntheticCar()
  cutNodes[1] = { ...cutNodes[1], extras: { entry: { rear: -500, front: 500, bottom: 200, belt: 600, top: 950, halfWidth: 850, left: [0, 1], right: [1, 1] } } }
  const cutPack = decodeHuskPack(packHusk(readGlbParts(glb(cutNodes)), cutMan))
  assert.ok(cutPack.header.doors?.fl, 'cut-pane pack with entry emits header.doors.fl')
  const cutLeftPane = cutPack.levels[0].parts.find((p) => p.name === 'pane_left_front_door')
  const cutRightPane = cutPack.levels[0].parts.find((p) => p.name === 'pane_right_front_door')
  assert.ok(cutLeftPane.animRanges?.every((r) => r[2] === 1), 'pane_left_front_door moves with driver door')
  assert.ok(cutRightPane.animRanges?.every(r => r[2] === 2), 'pane_right_front_door moves with its own door')

  // 4. Turned (-x facing) car with entry still classifies driver door on -z (left) and preserves cabin left card count.
  const flipNodes = nodes.map((n) => ({ ...n, positions: Float32Array.from(n.positions, (v, i) => (i % 3 === 1 ? v : -v)), normals: Float32Array.from(n.normals, (v, i) => (i % 3 === 1 ? v : -v)) }))
  const flipManifest = { ...manifest, wheels: { wheels: Object.fromEntries(Object.entries(manifest.wheels.wheels).map(([k, w]) => [k, { ...w, arch_centre_mm: [-w.arch_centre_mm[0], w.arch_centre_mm[1]] }])) } }
  const flipPack = decodeHuskPack(packHusk(readGlbParts(glb(flipNodes)), flipManifest))
  assert.equal(flipPack.header.turned, true)
  assert.ok(flipPack.header.doors.fr.hinge[2] > 0, 'turned car passenger hinge remains on the right')
  assert.ok(flipPack.header.doors?.fl.hinge[2] < 0, 'turned car hinge z remains on left (-z)')
  assert.equal(flipPack.levels[0].parts.find((p) => p.name === 'cabin').animRanges.filter((r) => r[2] === 1).reduce((a, r) => a + r[4], 0), leftTris * 3, 'turned car keeps exact cabin left card range')

  // 5. Malformed cabin extras.entry (out-of-bounds triangle slice) fails cleanly.
  const badNodes = cutNodes.map((n) => (n.name === 'cabin' ? { ...n, extras: { entry: { rear: -500, front: 500, bottom: 200, belt: 600, top: 950, halfWidth: 850, left: [0, 999], right: [0, 0] } } } : n))
  assert.throws(() => packHusk(readGlbParts(glb(badNodes)), cutMan), /exceeds cabin triangle count/, 'out-of-bounds entry.left rejected')

  ok(`driver door animation (#1409): hinge [${hinge.join(', ')}], L0 outside door ${outDoorMetal / 3} metal/trim + ${outDoorGlass / 3} glass tris, cabin card ${leftTris} tris; legacy & L4 untouched`)
}

{
  // A hard normal at glass duplicates an edge in exactly the same UV
  // island. A real chart jump has a different UV even if XYZ matches.
  const corner = (x, z, u, v, ny = 1) => [x, 1, z, 0, ny, 0, u, v, 0]
  const a = corner(0,0,0,0), b = corner(1,0,.4,0), c = corner(0,1,0,.4), d = corner(1,1,.4,.4)
  const level = (...points) => ({ parts: [{ name: 'outside', vertex: Float32Array.from(points.flat()),
    index: Uint32Array.from(points.keys()) }] })
  const near = level(a,b,c)
  const sharp = level(a,b,c,corner(1,0,.4,0,-1),d,corner(0,1,0,.4,-1))
  assert.equal(chartJumps(sharp, near).faces, 0)
  const other = corner(1,0,.6,0)
  assert.equal(chartJumps(level(a,b,c,other,d,corner(0,1,.6,.4)), level(a,other,c)).faces, 1)

  // A baked seam must survive on the topmost triangles. Cutting a gap
  // into the texture alone must fail at its physical length.
  const hood = { index: [0,1,2,0,2,3], vertex: [
    corner(40,26,0,0), corner(80,26,1,0), corner(80,36,1,1), corner(40,36,0,1),
  ].flat() }
  const texture = { width: 1000, height: 250, data: new Uint8Array(1000*250*4).fill(160) }
  for (let y = 118; y < 122; y++) texture.data.fill(15, 4000*y, 4000*(y+1))
  assert.equal(bakedJoint(hood, 1, texture).missing, 0)
  for (let y = 118; y < 122; y++) texture.data.fill(160, 4000*y + 800, 4000*y + 920)
  assert.equal(bakedJoint(hood, 1, texture).longest, 30)
  ok('glass normal copies preserve chart identity and a 30 mm gap in a baked joint is measured')
}

// ── Real packs (local only) ──
{
  const dir = join(process.env.VW_WORKBENCH_DIR || join(tmpdir(), 'vw-workbench'), 'husk')
  const packs = existsSync(dir) ? readdirSync(dir).filter((f) => /^[a-z0-9_-]+(\.phone)?\.bin$/i.test(f)) : []
  if (packs.length === 0) console.log(`  skip real packs (none in ${dir}: node sf/husk-pack.mjs <car.glb> <car.json> ${dir}/<name>.bin)`)
  for (const file of packs.sort()) {
    const pack = decodeHuskPack(readFileSync(join(dir, file)))
    if (file === 'hoshi_wrt.bin' || file === 'hoshi_wrt.phone.bin') assertHoodJoints(pack)
    const kinds = pack.parts.map((p) => p.kind)
    if (pack.header.variant === 'phone') {
      const full = join(dir, file.replace('.phone.bin', '.bin'))
      if (existsSync(full)) {
        const desk = decodeHuskPack(readFileSync(full)), drift = shadingDrift(desk, pack), jumps = chartJumps(desk.levels[0], pack.levels[0])
        assert.ok(jumps.cm2 < 50, `${file}: ${jumps.faces} body faces (${jumps.cm2.toFixed(0)} cm²) draw texels from between two charts`)
        assert.deepEqual(lostSwatches(desk.levels[0], pack.levels[0]), [], `${file}: trim colours`)
        // A pack at 3.3% drew a grey patch over the fuel door; one at 0.4% showed no such patch.
        assert.ok(drift < 0.01, `${file}: ${(drift * 100).toFixed(1)}% of the body shades over 20° off the desktop pack`)
        // Judged on frames: black wedges showed in the clear lamps at 2.6 % of the trim and above, none at 2.0 %. A black speck on the
        // hood and stray lines on the windscreen came with 1.5 % of the body, and not with 1.4 %. A hole in the body counts here too.
        const wrong = wrongColour(desk, pack)
        assert.ok(wrong.trim < 0.025, `${file}: ${(wrong.trim * 100).toFixed(1)}% of the lamps and trim shows another colour`)
        assert.ok(wrong.shell < 0.015, `${file}: ${(wrong.shell * 100).toFixed(2)}% of the body shows another colour`)
      }
    }
    // An uncut car (#1002) is one sealed body with its glass in the mask map: no cabin until its interior part comes.
    assert.ok(kinds.includes('paint') && (kinds.includes('cabin') || !kinds.includes('glass')), `${file}: outside, and a cabin behind cut panes`)
    for (const p of pack.parts) {
      assert.equal(p.index.length, p.triangles * 3, `${file} ${p.name}: triangles`)
      if (p.kind !== 'glass') assert.ok(p.colourBytes?.length, `${file} ${p.name}: colour map`)
    }
    // levelFaults judges a desktop pack's five levels; a phone pack starts at L1 (judged in the phone section above).
    if (pack.header.levels && pack.header.variant !== 'phone') assert.deepEqual(levelFaults(pack), [], `${file}: levels`)
    if (!(pack.header.version >= 3)) console.log(`  warn ${file}: pack version ${pack.header.version} has no panel or pane bindings (#1150): repack with sf/husk-pack.mjs`)
    else {
      const masked = pack.parts.some((p) => p.name === 'outside' && p.maskBytes) && !pack.parts.some((p) => p.kind === 'glass')
      assert.deepEqual(bindingFaults(pack, { panes: 2, glass: masked ? { coverage: 0.9, purity: 0.9 } : null }), [], `${file}: bindings`)
      const b = pack.header.bindings
      assert.ok(b.panes.some((p) => p.zone === 0) && b.panes.some((p) => p.zone === 1), `${file}: a windscreen and a rear pane`)
      assert.ok(b.panels[4].triangles > 0 && b.panels[5].triangles > 0, `${file}: both doors bind`)
      if (pack.parts.some((p) => p.edges === 'distance')) assert.deepEqual(partEdgeFaults(pack), [], `${file}: part edges`)
      ok(`${file}: bindings, ${b.panels.filter((p) => p.triangles).map((p) => p.name).join(', ')}; ${b.panes.length} panes (${b.panes.map((p) => p.zoneName).join(', ')})${b.glass ? `; glass ${JSON.stringify(b.glass)}` : ''}`)
    }
    const shell = pack.parts.find(p => p.name === 'outside')
    const fits = huskArchFit(shell.vertex, pack.header.wheels, { index: shell.index })
    assert.deepEqual(archFaults(fits, pack.header.wheels), [], `${file}: ${JSON.stringify(fits)}`)
    ok(`${file}: ${pack.parts.length} parts (${pack.parts.filter((p) => p.kind === 'glass').length} panes); ${pack.header.wheels.map((w, i) => `${w.name} dx ${fits[i].dx} dy ${fits[i].dy} gap ${fits[i].clearance} floor ${fits[i].bottom}`).join('; ')} (cm)`)
  }
}
