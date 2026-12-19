// Regression tests for the direct 10 cm coarse-core car pipeline and output gate (#1213, Option A-Lean #1141).
//
// Proves:
//   1. `wasmBakePose` + `buildCoarseCoreFromMesh` derive a single 6-connected 10 cm `Body.cells` core directly
//      from a car mesh (no 2.5 cm fine voxel skin), pruning detached dust and tagging glass/paint/interior.
//   2. `buildCoarseCoreRecordFromAssembled` / `assemble/core.mjs` + `assemble/coregate.mjs` emit a playable,
//      fine-skin-free `car-core.json` from an assembled `car.glb` + `car.json` that passes every gate row.
//   3. `core-gate.mjs` (`gateHeroCar`, `gateAssembledCar`, `gates/coarse-core.mjs`) rejects:
//        - any pre-#1141 car carrying fine `looks` (`per >= 2`), `detail` atlas, or `mechanical` bitset
//        - a disconnected coarse core (multiple 6-connected components)
//        - wheels embedded in solid coarse core cells or off the ground plane
//        - a coarse core misaligned with its visible exterior mesh
//   4. `assemble/gate_uncut.py --coregate` folds `coarse_core` into `gate.json` and flips `PASS` on failure.
//   5. The `skin_backing` row (#1148) passes skin over a solid core and fails skin with no core behind it the way the
//      runtime looks (a hollow shell with a panel recessed inside its wall, and a core drifted one cell), cases
//      `mesh_agreement` lets through.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  buildCoarseCoreFromMesh,
  buildCoarseCoreRecordFromAssembled,
  clearRoad,
  coarseRolesOf,
  decodeCoarseRuns,
  DEFAULT_GLASS_KIND,
  DEFAULT_INTERIOR_KIND,
  DEFAULT_PAINT_KIND,
  encodeCoarseRuns,
  repaintCoarse,
  triKindsFromHeroLabels,
} from '../sf/coarse-core.mjs'
import {
  checkMeshAgreement,
  checkNoFineSkin,
  checkWheelsInArches,
  CORE_GATE_LIMITS,
  countSixConnected,
  gateAssembledCar,
  gateHeroCar,
  SKIN_BACKING_BLOCKING,
} from '../sf/core-gate.mjs'
import { runCoreStage } from '../sf/assemble/core.mjs'
import { runCoreGateStage } from '../sf/assemble/coregate.mjs'
import { writePng } from '../sf/detail.mjs'
import { gate as coarseCoreGate } from '../sf/gates/coarse-core.mjs'
import { GATES } from '../sf/gates/index.mjs'
import { HERO_LAYER_BYTE, HERO_PART_ID } from '../page/hero-limits.mjs'
import { packHeroMesh } from '../sf/hero-mesh.mjs'

/** Appends a subdivided axis-aligned outward-wound box `[x0..x1, y0..y1, z0..z1]` into `{ pos, idx, uvs }`. */
function pushBox(out, x0, x1, y0, y1, z0, z1, step = 0) {
  const divs = (a, b) => (step > 0 ? Math.max(1, Math.ceil(Math.abs(b - a) / step)) : 1)
  const addFace = (p, uAxis, vAxis, nu, nv, flip) => {
    const base = out.pos.length / 3
    for (let j = 0; j <= nv; j++) {
      const vt = j / nv
      for (let i = 0; i <= nu; i++) {
        const ut = i / nu
        out.pos.push(
          p[0] + uAxis[0] * ut + vAxis[0] * vt,
          p[1] + uAxis[1] * ut + vAxis[1] * vt,
          p[2] + uAxis[2] * ut + vAxis[2] * vt,
        )
        out.uvs.push(ut, vt)
      }
    }
    const stride = nu + 1
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = base + j * stride + i
        const b = a + 1
        const c = a + stride + 1
        const d = a + stride
        if (flip) out.idx.push(a, c, b, a, d, c)
        else out.idx.push(a, b, c, a, c, d)
      }
    }
  }
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0
  const nx = divs(x0, x1), ny = divs(y0, y1), nz = divs(z0, z1)
  addFace([x0, y0, z0], [dx, 0, 0], [0, dy, 0], nx, ny, true)   // -z
  addFace([x0, y0, z1], [dx, 0, 0], [0, dy, 0], nx, ny, false)  // +z
  addFace([x0, y0, z0], [dx, 0, 0], [0, 0, dz], nx, nz, false)  // -y
  addFace([x0, y1, z0], [dx, 0, 0], [0, 0, dz], nx, nz, true)   // +y
  addFace([x0, y0, z0], [0, dy, 0], [0, 0, dz], ny, nz, true)   // -x
  addFace([x1, y0, z0], [0, dy, 0], [0, 0, dz], ny, nz, false)  // +x
}

/** Builds a synthetic watertight car-shaped mesh with empty wheel arches in assembler metres (x forward, y up, z right). */
function buildSyntheticAssembledCar(occupants, s = 0.20, bar = false) {
  // Car length = 4.6 m (46 coarse cells), width = 1.8 m (18 coarse cells), height = 1.44 m (15 coarse cells).
  // Car body floor sits at y = 0.25 m above tyre bottom (ground y = 0).
  // Wheel arches carved at front x = +1.35 m and rear x = -1.35 m (radius = 0.34 m, width = 0.24 m).
  const out = { pos: [], idx: [], uvs: [] }
  // 1. Center chassis spine running full length between left/right wheel wells (x in [-2.30, +2.30], |z| <= 0.50 m).
  pushBox(out, -2.30, 2.30, 0.25, 0.85, -0.50, 0.50, s)
  // 2. Upper beltline & fenders running full width ABOVE the wheel arches (y in [0.76, 0.96], |z| <= 0.90 m).
  pushBox(out, -2.30, 2.30, 0.76, 0.96, -0.90, 0.90, s)
  // 3. Side sills between front and rear arches (x in [-0.88, +0.88], y in [0.25, 0.78], |z| <= 0.90 m).
  pushBox(out, -0.88, 0.88, 0.25, 0.78, -0.90, 0.90, s)
  // 4. Front bumper apron ahead of front arch (x in [+1.82, +2.30]).
  pushBox(out, 1.82, 2.30, 0.25, 0.78, -0.90, 0.90, s)
  // 5. Rear bumper apron behind rear arch (x in [-2.30, -1.82]).
  pushBox(out, -2.30, -1.82, 0.25, 0.78, -0.90, 0.90, s)
  // 6. Greenhouse / cabin roof (x in [-1.05, +0.65], y in [0.92, 1.44], |z| <= 0.72 m).
  pushBox(out, -1.05, 0.65, 0.92, 1.44, -0.72, 0.72, s)

  const positions = Float32Array.from(out.pos)
  const normals = new Float32Array(positions.length)
  for (let i = 0; i < normals.length; i += 3) normals[i + 1] = 1
  const uvs = Float32Array.from(out.uvs)
  const indices = Uint32Array.from(out.idx)
  const maskRgba = new Uint8Array(4 * 4 * 4)
  const maskPng = writePng(4, 4, maskRgba)

  // Pack minimal GLB v2 with `outside` node + an extra `cabin` node (proving #1214's cabin node is ignored
  // by `core.mjs` and `coregate.mjs`) + embedded `extras.maskTexture`.
  const cabinOut = { pos: [], idx: [], uvs: [] }
  if (bar) pushBox(cabinOut, -0.3, -0.1, 1.42, 1.56, -0.6, 0.6, 0.1) // a patrol car's light bar, standing on the roof
  else pushBox(cabinOut, -0.5, 0.5, 0.4, 2.2, -0.4, 0.4, 2) // deliberately tall cabin box protruding well above roof
  const cPos = Float32Array.from(cabinOut.pos)
  const cNorm = new Float32Array(cPos.length)
  for (let i = 0; i < cNorm.length; i += 3) cNorm[i + 1] = 1
  const cIdx = Uint32Array.from(cabinOut.idx)

  const pad4 = (n) => (n + 3) & ~3
  const pBytes = Buffer.from(positions.buffer)
  const nBytes = Buffer.from(normals.buffer)
  const uBytes = Buffer.from(uvs.buffer)
  const iBytes = Buffer.from(indices.buffer)
  const mBytes = Buffer.from(maskPng)
  const cpBytes = Buffer.from(cPos.buffer)
  const cnBytes = Buffer.from(cNorm.buffer)
  const ciBytes = Buffer.from(cIdx.buffer)
  const offP = 0
  const offN = pad4(offP + pBytes.length)
  const offU = pad4(offN + nBytes.length)
  const offI = pad4(offU + uBytes.length)
  const offM = pad4(offI + iBytes.length)
  const offCP = pad4(offM + mBytes.length)
  const offCN = pad4(offCP + cpBytes.length)
  const offCI = pad4(offCN + cnBytes.length)
  const binLen = pad4(offCI + ciBytes.length)
  const bin = Buffer.alloc(binLen)
  pBytes.copy(bin, offP)
  nBytes.copy(bin, offN)
  uBytes.copy(bin, offU)
  iBytes.copy(bin, offI)
  mBytes.copy(bin, offM)
  cpBytes.copy(bin, offCP)
  cnBytes.copy(bin, offCN)
  ciBytes.copy(bin, offCI)

  const jsonObj = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'outside', mesh: 0 },
      bar ? { name: 'lamp_bar', mesh: 1 } : { name: 'cabin', mesh: 1, extras: { occupants } },
    ],
    meshes: [
      {
        primitives: [{
          attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
          indices: 3,
          material: 0,
        }],
      },
      {
        primitives: [{
          attributes: { POSITION: 4, NORMAL: 5 },
          indices: 6,
          material: 0,
        }],
      },
    ],
    materials: [{
      pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1] },
      extras: { maskTexture: { index: 0 } },
    }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 4, mimeType: 'image/png' }],
    bufferViews: [
      { buffer: 0, byteOffset: offP, byteLength: pBytes.length },
      { buffer: 0, byteOffset: offN, byteLength: nBytes.length },
      { buffer: 0, byteOffset: offU, byteLength: uBytes.length },
      { buffer: 0, byteOffset: offI, byteLength: iBytes.length },
      { buffer: 0, byteOffset: offM, byteLength: mBytes.length },
      { buffer: 0, byteOffset: offCP, byteLength: cpBytes.length },
      { buffer: 0, byteOffset: offCN, byteLength: cnBytes.length },
      { buffer: 0, byteOffset: offCI, byteLength: ciBytes.length },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: normals.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: uvs.length / 2, type: 'VEC2' },
      { bufferView: 3, componentType: 5125, count: indices.length, type: 'SCALAR' },
      { bufferView: 5, componentType: 5126, count: cPos.length / 3, type: 'VEC3' },
      { bufferView: 6, componentType: 5126, count: cNorm.length / 3, type: 'VEC3' },
      { bufferView: 7, componentType: 5125, count: cIdx.length, type: 'SCALAR' },
    ],
    buffers: [{ byteLength: binLen }],
  }
  const jsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8')
  const jsonPad = Buffer.alloc(pad4(jsonRaw.length), 0x20)
  jsonRaw.copy(jsonPad)
  const total = 12 + 8 + jsonPad.length + 8 + bin.length
  const glb = Buffer.alloc(total)
  glb.writeUInt32LE(0x46546c67, 0)
  glb.writeUInt32LE(2, 4)
  glb.writeUInt32LE(total, 8)
  glb.writeUInt32LE(jsonPad.length, 12)
  glb.writeUInt32LE(0x4e4f534a, 16)
  jsonPad.copy(glb, 20)
  const binOff = 20 + jsonPad.length
  glb.writeUInt32LE(bin.length, binOff)
  glb.writeUInt32LE(0x004e4942, binOff + 4)
  bin.copy(glb, binOff + 8)

  // Manifest in car mm: body floor at y = 0.25 m = 250 mm, tyre bottom at y = 0 (-250 mm below body floor).
  // `huskFrame` expects `arch_centre_mm: [x_forward_mm, y_above_body_floor_mm]`,
  // `default_centre_y_mm` (above body floor), `radius_mm.default`, `width_mm.default`, `default_outer_face_outboard_mm`.
  const mkWheel = (xFwdMm) => ({
    arch_centre_mm: [xFwdMm, 120],
    default_centre_y_mm: 90,
    radius_mm: { default: 340, min: 300, max: 380 },
    width_mm: { default: 240, min: 200, max: 280 },
    default_outer_face_outboard_mm: 880,
    arch_radius_mm: 400,
  })
  const manifest = {
    car_length_mm: 4600,
    wheels: {
      wheels: {
        front_left: mkWheel(1350),
        front_right: mkWheel(1350),
        rear_left: mkWheel(-1350),
        rear_right: mkWheel(-1350),
      },
    },
  }
  return { glbBytes: new Uint8Array(glb), manifest }
}

/** Builds a minimal valid HMS1 hero buffer + matching coarse-only car record for hero-gate testing. */
function buildSyntheticHeroPair() {
  const out = { pos: [], idx: [], uvs: [] }
  // Fine-cell coordinates (per = 4): 46x15x18 coarse = 184x60x72 fine.
  // Body spine + upper fenders + sills + bumpers + cabin with clear wheel arches around x=38, 146, y=14, r=13.5.
  const s = 4
  const boxes = [
    [4, 180, 10, 34, 18, 54],   // spine
    [4, 180, 31, 40, 2, 70],    // upper fenders over arches
    [56, 128, 10, 32, 2, 70],   // sills between arches
    [164, 180, 10, 32, 2, 70],  // front bumper
    [4, 20, 10, 32, 2, 70],     // rear bumper
    [48, 118, 38, 58, 10, 62],  // greenhouse
  ]
  for (const b of boxes) pushBox(out, ...b, s)
  // Drop buried faces strictly inside another box so the test mesh represents an exterior shell, not internal bulkheads.
  const keptPos = [], keptIdx = [], remap = new Map()
  for (let t = 0; t < out.idx.length; t += 3) {
    const a = out.idx[t], b = out.idx[t + 1], c = out.idx[t + 2]
    const mx = (out.pos[a * 3] + out.pos[b * 3] + out.pos[c * 3]) / 3
    const my = (out.pos[a * 3 + 1] + out.pos[b * 3 + 1] + out.pos[c * 3 + 1]) / 3
    const mz = (out.pos[a * 3 + 2] + out.pos[b * 3 + 2] + out.pos[c * 3 + 2]) / 3
    const buried = boxes.some(([x0, x1, y0, y1, z0, z1]) =>
      mx > x0 + 0.01 && mx < x1 - 0.01 && my > y0 + 0.01 && my < y1 - 0.01 && mz > z0 + 0.01 && mz < z1 - 0.01)
    if (buried) continue
    for (const v of [a, b, c]) {
      let nv = remap.get(v)
      if (nv === undefined) {
        nv = keptPos.length / 3
        remap.set(v, nv)
        keptPos.push(out.pos[v * 3], out.pos[v * 3 + 1], out.pos[v * 3 + 2])
      }
      keptIdx.push(nv)
    }
  }
  out.pos = keptPos
  out.idx = keptIdx

  const indices = Uint32Array.from(out.idx)
  const hmsBytes = packBoxes(out)

  const coarseSize = [46, 15, 18]
  const labels = new Uint8Array(indices.length / 3).fill(HERO_LAYER_BYTE.BODY_PAINT)
  const core = buildCoarseCoreFromMesh({
    positions: Float32Array.from(out.pos),
    indices,
    triKinds: triKindsFromHeroLabels(labels),
    coarseSize,
    scale: 0.25,
    offset: [0, 0, 0],
    symmetrize: true,
    singleComponent: true,
  })
  const body = encodeCoarseRuns(core.kinds)
  body.roles = coarseRolesOf(body.palette, (k) => k === DEFAULT_PAINT_KIND)
  const record = {
    name: 'Synthetic Hero',
    kind: 'car',
    size: coarseSize,
    body,
    motor: {
      front: 0,
      feet: [
        { at: [36.5, 4.0, 2.2], reach: 5.5, steers: true, drives: false },
        { at: [36.5, 4.0, 15.8], reach: 5.5, steers: true, drives: false },
        { at: [9.5, 4.0, 2.2], reach: 5.5, steers: false, drives: true },
        { at: [9.5, 4.0, 15.8], reach: 5.5, steers: false, drives: true },
      ],
    },
    controls: 'drive',
    seats: [[24.8, 3.0, 6.0], [24.8, 3.0, 12.0]],
    eye: [24.4, 11.5, 6.1],
    looks: [],
    variants: [{ name: 'white', body: body.palette, looks: [] }],
    heroRestBox: { size: [184, 60, 72], per: 4, low: [0, 0, 0] },
    heroWheels: [
      { centerLat: 2.2, restHubY: 3.4, minY: 0, radius: 3.4, width: 2.4, maxBump: 0.85 },
      { centerLat: 15.8, restHubY: 3.4, minY: 0, radius: 3.4, width: 2.4, maxBump: 0.85 },
      { centerLat: 2.2, restHubY: 3.4, minY: 0, radius: 3.4, width: 2.4, maxBump: 0.85 },
      { centerLat: 15.8, restHubY: 3.4, minY: 0, radius: 3.4, width: 2.4, maxBump: 0.85 },
    ],
  }
  return { record, hmsBytes }
}

test('buildCoarseCoreFromMesh emits a single 6-connected 10 cm core and prunes detached dust', () => {
  const out = { pos: [], idx: [], uvs: [] }
  // Main car hull in fine cells [4..176, 8..56, 4..68] + detached floating dust box at x=[188..194]
  pushBox(out, 4, 176, 8, 56, 4, 68)
  const mainTris = out.idx.length / 3
  pushBox(out, 188, 194, 8, 16, 30, 42)
  const totalTris = out.idx.length / 3
  const triKinds = new Uint16Array(totalTris).fill(DEFAULT_PAINT_KIND)
  // Mark top face triangles of the main box as glass
  triKinds[6] = DEFAULT_GLASS_KIND
  triKinds[7] = DEFAULT_GLASS_KIND
  assert.ok(mainTris < totalTris)

  const core = buildCoarseCoreFromMesh({
    positions: Float32Array.from(out.pos),
    indices: Uint32Array.from(out.idx),
    triKinds,
    coarseSize: [50, 15, 18],
    scale: 0.25,
    offset: [0, 0, 0],
    symmetrize: true,
    singleComponent: true,
    paintKind: DEFAULT_PAINT_KIND,
    interiorKind: DEFAULT_INTERIOR_KIND,
  })
  assert.equal(core.componentsAfter, 1, 'detached dust must be pruned to 1 component')
  assert.ok(core.droppedCells > 0, 'droppedCells records removed dust cells')
  const comp = countSixConnected(core.kinds, core.size)
  assert.equal(comp.pass, true)
  assert.equal(comp.components, 1)
  assert.ok(core.kinds.includes(DEFAULT_GLASS_KIND), 'coarse core keeps glass material on glazed faces')
  assert.ok(core.kinds.includes(DEFAULT_INTERIOR_KIND), 'coarse core fills enclosed interior')
})

test('a body on the road keeps its lowest row empty, and one with clearance keeps every cell', () => {
  const size = [10, 4, 6], cells = new Uint16Array(240).fill(DEFAULT_PAINT_KIND)
  const car = (y) => ({ size, motor: { feet: [{ at: [2, y, 1], reach: 5.5 }] }, body: encodeCoarseRuns(cells) })
  const low = car(3.3), high = car(2)
  assert.equal(clearRoad(low), 60)
  const left = decodeCoarseRuns(low.body, 240)
  assert.ok(left.subarray(0, 60).every((k) => k === 0) && left.subarray(60).every((k) => k === DEFAULT_PAINT_KIND))
  assert.equal(clearRoad(low), 0, 'a second pass finds nothing')
  assert.equal(clearRoad(high), 0)
  assert.deepEqual(decodeCoarseRuns(high.body, 240), cells)
})

test('factory seats and eye follow the fitted cabin in body cells, including the tyre offset', () => {
  const anchors = { seats: [[-125, 305, -360], [-125, 305, 360]], eye: [-125, 950, -360] }
  const build = () => buildCoarseCoreRecordFromAssembled(buildSyntheticAssembledCar(anchors)).record
  const { seats, eye, size: [w, , d] } = build()
  assert.deepEqual(seats, [[w / 2 - 1.25, 5.55, d / 2 - 3.6], [w / 2 - 1.25, 5.55, d / 2 + 3.6]])
  assert.deepEqual(eye, [w / 2 - 1.25, 12, d / 2 - 3.6])
  anchors.eye[0] = 9000
  assert.throws(build, /anchor outside/)
})

test('a light bar on the roof has cells of its own, and nothing else of the body changes', () => {
  // A damaged car is drawn only where its cells are: without them the bar was cut off level with the roof (#1972).
  const of = (bar) => { const { record } = buildCoarseCoreRecordFromAssembled(buildSyntheticAssembledCar(undefined, 0.20, bar)); return { ...record, cells: decodeCoarseRuns(record.body, record.size[0] * record.size[1] * record.size[2]) } }
  const plain = of(false), barred = of(true), [w, h, d] = plain.size
  assert.deepEqual(barred.size, plain.size)
  const added = []
  for (let i = 0; i < plain.cells.length; i++) if (plain.cells[i] !== barred.cells[i]) added.push([i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d, barred.cells[i]])
  assert.ok(added.length >= 12 && added.every(([x, y, z, kind]) => kind !== 0 && x >= w / 2 - 4 && x <= w / 2 && y >= 14 && Math.abs(z + 0.5 - d / 2) <= 7), JSON.stringify(added.slice(0, 9)))
  assert.ok(Math.max(...added.map((c) => c[1])) === 15 && h > 15, 'up to the top of the bar')
  assert.deepEqual([barred.seats.length, barred.motor.feet], [plain.seats.length, plain.motor.feet])
})

test('assembled GLB -> core.mjs -> coregate.mjs emits a fine-skin-free core that passes all gate rows', () => {
  const { glbBytes, manifest } = buildSyntheticAssembledCar()
  const built = buildCoarseCoreRecordFromAssembled({ glbBytes, manifest, name: 'Test Sedan' })
  assert.deepEqual(built.record.looks, [], 'assembled car-core emits zero fine looks')
  assert.equal(built.record.detail, undefined, 'assembled car-core emits no fine detail atlas')
  assert.equal(built.record.mechanical, undefined, 'assembled car-core emits no fine mechanical bitset')
  assert.equal(built.stats.componentsAfter, 1)

  const direct = gateAssembledCar({ record: built.record, glbBytes, manifest })
  assert.equal(direct.pass, true, `expected assembled gate to pass: ${direct.why} (${JSON.stringify(direct.rows)})`)

  // The same flat panels can be just two triangles each in a reduced level.
  const sparse = buildSyntheticAssembledCar(undefined, 0)
  const reduced = gateAssembledCar({ record: built.record, glbBytes: sparse.glbBytes, manifest })
  assert.equal(reduced.pass, true, `unchanged panels at lower detail: ${reduced.why}`)

  // Also test the CLI stage wrappers (`assemble/core.mjs` + `assemble/coregate.mjs`) on disk.
  const tmp = mkdtempSync(join(tmpdir(), 'vw-coarse-core-'))
  try {
    const glbPath = join(tmp, 'car.glb')
    const manPath = join(tmp, 'car.json')
    const corePath = join(tmp, 'car-core.json')
    const gatePath = join(tmp, 'coregate.json')
    writeFileSync(glbPath, glbBytes)
    writeFileSync(manPath, JSON.stringify(manifest))
    runCoreStage(glbPath, manPath, corePath, { name: 'Test Sedan' })
    const out = runCoreGateStage(corePath, glbPath, manPath, gatePath)
    assert.equal(out.PASS, true, `coregate stage should PASS: ${out.why}`)
    assert.deepEqual(out.pass, {
      no_fine_skin: true,
      single_component: true,
      wheels_in_arches: true,
      mesh_agreement: true,
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('core-gate rejects pre-#1141 fine skins, disconnected cores, embedded wheels, and misaligned meshes', async () => {
  const { record, hmsBytes } = buildSyntheticHeroPair()
  const tmp = mkdtempSync(join(tmpdir(), 'vw-core-gate-'))
  try {
    const sha = 'a'.repeat(64)
    writeFileSync(join(tmp, `${sha}.hms`), hmsBytes)
    const clean = { ...record, heroMesh: { version: 1, url: `${sha}.hms`, sha256: sha, byteLength: hmsBytes.length } }
    writeFileSync(join(tmp, 'clean.json'), JSON.stringify(clean))

    // 1. Clean coarse-only car passes both `gateHeroCar` and the `gates/coarse-core.mjs` module.
    const ok = gateHeroCar({ bakeDir: tmp, id: 'clean' })
    assert.equal(ok.pass, true, `clean synthetic hero must pass: ${ok.why} ${JSON.stringify(ok.rows)}`)
    const modOk = await coarseCoreGate.run({ id: 'clean', bakeDir: tmp })
    assert.equal(modOk.status, 'pass')
    assert.ok(GATES.some((g) => g.id === 'coarse-core' && g.blocking === true), 'coarse-core registered as blocking output gate')

    // 2. Pre-#1141 car carrying fine `looks` (per=4), `detail` atlas, and `mechanical` bitset MUST FAIL.
    const pre1141 = {
      ...clean,
      looks: [{ per: 4, size: [184, 60, 72], low: [0, 0, 0], palette: [0, 1], runs: 'AA==' }],
      detail: { size: [1416, 1040], png: 'iVBORw0KGgo=' },
      mechanical: { size: [46, 15, 18], runs: 'AA==' },
    }
    writeFileSync(join(tmp, 'pre1141.json'), JSON.stringify(pre1141))
    const preRes = gateHeroCar({ bakeDir: tmp, id: 'pre1141' })
    assert.equal(preRes.pass, false, 'pre-#1141 car must FAIL core-gate')
    assert.equal(preRes.rows.no_fine_skin.pass, false)
    assert.match(preRes.rows.no_fine_skin.why, /fine look/i)
    assert.equal((await coarseCoreGate.run({ id: 'pre1141', bakeDir: tmp })).status, 'fail')

    // 3. Disconnected coarse core (2 separate 6-connected components) MUST FAIL.
    const [cw, ch, cd] = clean.size
    const discKinds = decodeCoarseRuns(clean.body, cw * ch * cd)
    discKinds[0] = DEFAULT_PAINT_KIND // isolated corner cell at (0, 0, 0)
    const discComp = countSixConnected(discKinds, clean.size)
    assert.equal(discComp.pass, false)
    assert.equal(discComp.components, 2)

    // 4. Wheel embedded inside solid coarse core cells MUST FAIL `wheels_in_arches`.
    const filledKinds = decodeCoarseRuns(clean.body, cw * ch * cd)
    // Solidly pack the front-left wheel arch at x=36, y=3, z=2.
    for (let y = 1; y <= 6; y++) for (let z = 1; z <= 3; z++) for (let x = 34; x <= 39; x++) {
      filledKinds[(y * cd + z) * cw + x] = DEFAULT_PAINT_KIND
    }
    const filledBody = encodeCoarseRuns(filledKinds)
    filledBody.roles = clean.body.roles
    const embedded = { ...clean, body: filledBody }
    writeFileSync(join(tmp, 'embedded.json'), JSON.stringify(embedded))
    const embRes = gateHeroCar({ bakeDir: tmp, id: 'embedded' })
    assert.equal(embRes.pass, false, 'wheels embedded in solid coarse cells must FAIL')
    assert.equal(embRes.rows.wheels_in_arches.pass, false)

    // 5. Coarse core misaligned from mesh (and out-of-bounds mesh extending beyond `[0..size)`) MUST FAIL `mesh_agreement`.
    const cleanKinds = decodeCoarseRuns(clean.body, cw * ch * cd)
    const shifted = checkMeshAgreement(
      Float32Array.from([10, 5, 5, 20, 5, 5, 30, 5, 5, 50, 10, 10]),
      cleanKinds,
      clean.size,
    )
    assert.equal(shifted.pass, false)
    assert.ok(shifted.maxBoundsDiff > CORE_GATE_LIMITS.boundsMaxDiff)
    // A single mesh point protruding 4 cells past the coarse grid must never clamp to distance 0.
    const oob = checkMeshAgreement(
      Float32Array.from([cw + 4.0, 5, 9, 20, 5, 9]),
      cleanKinds,
      clean.size,
    )
    assert.equal(oob.pass, false)
    assert.ok(oob.meshToCoreMax >= 3.5, `out-of-bounds mesh point must report true distance, got ${oob.meshToCoreMax}`)

    // 6. Pre-#1141 car without heroMesh sidecar MUST return `fail` (blocking), never `unmeasured`.
    const noSidecar = structuredClone(clean)
    delete noSidecar.heroMesh
    noSidecar.looks = [{ per: 4, size: [184, 60, 72], low: [0, 0, 0], palette: [0, 1], runs: 'AA==' }]
    writeFileSync(join(tmp, 'no-sidecar.json'), JSON.stringify(noSidecar))
    const noSidecarRes = await coarseCoreGate.run({ id: 'no-sidecar', bakeDir: tmp })
    assert.equal(noSidecarRes.status, 'fail', `missing heroMesh must fail, not unmeasured (got ${noSidecarRes.status})`)
    assert.match(noSidecarRes.note, /fine look|heroMesh/)

    // 7. Missing bake returns `unmeasured`, never `pass`.
    assert.equal((await coarseCoreGate.run({ id: 'missing-car', bakeDir: tmp })).status, 'unmeasured')

    // 8. Mismatched triKinds length throws explicitly instead of silently dropping glass/lamp tags.
    assert.throws(
      () => buildCoarseCoreFromMesh({
        positions: Float32Array.from([0, 0, 0, 4, 0, 0, 0, 4, 0]),
        indices: Uint32Array.from([0, 1, 2]),
        triKinds: new Uint16Array(0),
        coarseSize: [4, 4, 4],
      }),
      /does not match triangle count/,
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

/** Packs `out` boxes into HMS1 bytes with each face's own outward normal (pushBox faces share no vertices). */
function packBoxes(out) {
  const nVerts = out.pos.length / 3
  const normals = new Float32Array(nVerts * 3)
  for (let t = 0; t < out.idx.length; t += 3) {
    const [a, b, c] = [out.idx[t], out.idx[t + 1], out.idx[t + 2]]
    const e1 = [0, 1, 2].map((k) => out.pos[b * 3 + k] - out.pos[a * 3 + k])
    const e2 = [0, 1, 2].map((k) => out.pos[c * 3 + k] - out.pos[a * 3 + k])
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
    const l = Math.hypot(...n) || 1
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) normals[v * 3 + k] = n[k] / l
  }
  const vertices = new Float32Array(nVerts * 8)
  const tags = new Uint8Array(nVerts * 4)
  for (let i = 0; i < nVerts; i++) {
    vertices.set([out.pos[i * 3], out.pos[i * 3 + 1], out.pos[i * 3 + 2], normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2], 0.5, 0.5], i * 8)
    tags[i * 4] = HERO_LAYER_BYTE.BODY_PAINT
    tags[i * 4 + 3] = HERO_PART_ID.BODY
  }
  const indices = Uint16Array.from(out.idx)
  return packHeroMesh({ vertices, indices, tags, ranges: Uint32Array.from([0, indices.length, HERO_LAYER_BYTE.BODY_PAINT, 0]), atlas: new Uint8Array(128 * 128 * 4) })
}

test('skin_backing fails skin the runtime finds no core behind, where mesh_agreement passes (#1148)', () => {
  // A 40x10x16 coarse body (160x40x64 rest cells at per 4) inside a 42x12x18 grid with a one-cell margin.
  const size = [42, 12, 18], [cw, ch, cd] = size
  const inBody = (x, y, z) => x >= 1 && x <= 40 && y >= 1 && y <= 10 && z >= 1 && z <= 16
  const solid = new Uint16Array(cw * ch * cd), shell = new Uint16Array(cw * ch * cd)
  for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < cw; x++) {
    if (!inBody(x, y, z)) continue
    const i = (y * cd + z) * cw + x
    solid[i] = DEFAULT_PAINT_KIND
    // The post-#1213 core is a hollow shell: walls two cells thick.
    if (x <= 2 || x >= 39 || y <= 2 || y >= 9 || z <= 2 || z >= 15) shell[i] = DEFAULT_PAINT_KIND
  }
  const recordOf = (kinds, low = [0, 0, 0]) => {
    const body = encodeCoarseRuns(kinds)
    body.roles = coarseRolesOf(body.palette, (k) => k === DEFAULT_PAINT_KIND)
    return { name: 'Backing', kind: 'car', size, body, looks: [], variants: [], heroRestBox: { size: [168, 48, 72], per: 4, low } }
  }
  // The skin runs half a rest cell inside the body's cells, as a voxelised core contains its own surface.
  const box = { pos: [], idx: [], uvs: [] }
  pushBox(box, 4.5, 163.5, 4.5, 43.5, 4.5, 67.5, 4)
  const boxBytes = packBoxes(box)

  // 1. Skin on a solid core: backed everywhere.
  const ok = gateHeroCar({ record: recordOf(solid), hmsBytes: boxBytes })
  assert.equal(ok.rows.skin_backing.pass, true, ok.rows.skin_backing.why)
  assert.ok(ok.rows.skin_backing.unbackedShare < 0.001, ok.rows.skin_backing.why)
  assert.equal(ok.rows.mesh_agreement.pass, true, ok.rows.mesh_agreement.why)

  // 2. The 2026-12-09 case: the lower rear panel sits 2.5 cells in from the shell's outer face, just past its
  //    two-cell wall, under an overhang that keeps the outline. The core agrees with the skin within a cell at p95,
  //    but the runtime searches inward only, finds the hollow, and the panel would vanish the moment the car is cut.
  const recessed = { pos: [], idx: [], uvs: [] }
  pushBox(recessed, 14, 163.5, 4.5, 43.5, 4.5, 67.5, 4)
  pushBox(recessed, 4.5, 14, 24.5, 43.5, 4.5, 67.5, 4)
  const recessedBytes = packBoxes(recessed)
  const hollow = gateHeroCar({ record: recordOf(shell), hmsBytes: recessedBytes })
  assert.equal(hollow.rows.mesh_agreement.pass, true, `mesh_agreement lets the recess through: ${hollow.rows.mesh_agreement.why}`)
  assert.equal(hollow.rows.skin_backing.pass, false, hollow.rows.skin_backing.why)
  assert.ok(hollow.rows.skin_backing.worstPatchCm2 >= 1000, hollow.rows.skin_backing.why)
  assert.equal(SKIN_BACKING_BLOCKING, true, 'skin_backing must be blocking (#1228)')
  assert.equal(hollow.rows.skin_backing.blocking, true)
  assert.equal(hollow.pass, false, 'a hollow core that drops skin on a cut must fail the gate (#1228)')
  assert.match(hollow.why, /skin_backing:/)

  // 3. Building the coarse core directly from the recessed mesh with `hollowCabin: true` keeps a 2-cell outer
  //    shell plus every mesh-touched cell, so the recessed lower rear panel stays backed (#1228).
  const rebuilt = buildCoarseCoreFromMesh({
    positions: Float32Array.from(recessed.pos),
    indices: Uint32Array.from(recessed.idx),
    coarseSize: size,
    scale: 0.25,
    offset: [0, 0, 0],
    symmetrize: true,
    singleComponent: true,
    hollowCabin: true,
    paintKind: DEFAULT_PAINT_KIND,
    interiorKind: DEFAULT_INTERIOR_KIND,
  })
  const backed = gateHeroCar({ record: recordOf(rebuilt.kinds), hmsBytes: recessedBytes })
  assert.equal(backed.rows.skin_backing.pass, true, backed.rows.skin_backing.why)
  assert.ok(backed.rows.skin_backing.unbackedShare <= CORE_GATE_LIMITS.skinUnbackedShareMax, backed.rows.skin_backing.why)
  assert.ok(backed.rows.skin_backing.worstPatchCm2 <= CORE_GATE_LIMITS.skinWorstPatchCm2, backed.rows.skin_backing.why)

  // 4. Offset drift: the same skin over a core registered one cell off.
  const drift = gateHeroCar({ record: recordOf(solid, [1, 0, 0]), hmsBytes: boxBytes })
  assert.equal(drift.rows.skin_backing.pass, false, drift.rows.skin_backing.why)
  assert.equal(drift.pass, false, 'offset drift failing skin_backing must fail the gate')
})

/** Resolved from this file, so the check runs from the repository root or from engine/ (the check runner's cwd). */
const GATE_UNCUT = fileURLToPath(new URL('../sf/assemble/gate_uncut.py', import.meta.url))

test('gate_uncut.py folds --coregate into gate.json and fails PASS when coarse_core fails', () => {
  const py = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  if (py.status !== 0) return
  const tmp = mkdtempSync(join(tmpdir(), 'vw-gate-uncut-'))
  try {
    const w = (name, obj) => { const p = join(tmp, name); writeFileSync(p, JSON.stringify(obj)); return p }
    const mg = w('maskgate.json', { PASS: true, why: 'ok', glass_rows: {} })
    const lg = w('lampgate.json', { PASS: true, why: 'ok' })
    const wg = w('wheelgate.json', { pass: true })
    const zg = w('zebra.json', { limit_edge_mm_p95: 15, glass_source: 'mask', views: { side: { glass: { measured_m2: 0.5, edge_mm_p95: 7.0 }, paint: { measured_m2: 1.0, edge_mm_p95: 8.0 } } } })
    const cg = w('crease.json', { pass_at_0_8: { car: true }, 'pass_at_0.8': { car: true }, min_share_of_ref: { car: 0.9 } })
    const ccPass = w('coregate-pass.json', { PASS: true, pass: { no_fine_skin: true, single_component: true, wheels_in_arches: true, mesh_agreement: true }, why: 'all ok' })
    const ccFail = w('coregate-fail.json', { PASS: false, pass: { no_fine_skin: false, single_component: true, wheels_in_arches: true, mesh_agreement: true }, why: 'no_fine_skin: fine look present' })
    const outPass = join(tmp, 'gate-pass.json')
    const outFail = join(tmp, 'gate-fail.json')

    const r1 = spawnSync('python3', ['-I', GATE_UNCUT, mg, lg, wg, zg, cg, outPass, '--coregate', ccPass], { encoding: 'utf8' })
    assert.equal(r1.status, 0, r1.stderr)
    const g1 = JSON.parse(readFileSync(outPass, 'utf8'))
    assert.equal(g1.PASS, true)
    assert.equal(g1.rows.coarse_core.pass, true)

    const r2 = spawnSync('python3', ['-I', GATE_UNCUT, mg, lg, wg, zg, cg, outFail, '--coregate', ccFail], { encoding: 'utf8' })
    assert.equal(r2.status, 0, r2.stderr)
    const g2 = JSON.parse(readFileSync(outFail, 'utf8'))
    assert.equal(g2.PASS, false)
    assert.equal(g2.rows.coarse_core.pass, false)
    assert.match(g2.rows.coarse_core.why, /fine look/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DEFAULT_PAINT_KIND sits at mid-grey so silver/black/white/red repaints stay distinct', () => {
  const pal = [0, DEFAULT_PAINT_KIND, DEFAULT_GLASS_KIND, DEFAULT_INTERIOR_KIND]
  const isPaint = (k) => k === DEFAULT_PAINT_KIND
  const colOf = (k) => (k >> 8) & 255
  const white = colOf(repaintCoarse(pal, isPaint, 'white')[1])
  const silver = colOf(repaintCoarse(pal, isPaint, 'silver')[1])
  const black = colOf(repaintCoarse(pal, isPaint, 'black')[1])
  const red = colOf(repaintCoarse(pal, isPaint, 'red')[1])
  assert.notEqual(silver, white, `silver (${silver}) must not collapse to pure white (${white})`)
  assert.ok(black >= 11, `black paint (${black}) must be dark charcoal, not light grey`)
  assert.notEqual(red, white)
})
