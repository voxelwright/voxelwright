// node engine/test/lib/source-fair.ts  (offline core built, Cargo installed)
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bodyData, fairSourceGlb, paintClasses, parseGlb, publishFair, sourcePose, SOURCE_FAIR_DEFAULTS, SOURCE_FAIR_UNIFIED, thinProtrusions, verifiedFair, weldUvSplits, writeGlb } from '../../sf/source-fair.mjs'
import { checkMovement, scanPanels, rejectPanels } from '../../sf/fair-shape.mjs'
import { filterSource } from '../../sf/fair-native.mjs'
import { writePng } from '../../sf/detail.mjs'

interface FairMark {
  version: number
  lengthMm: number
  unified?: boolean
  continuous?: boolean
  darkVertices?: number
  digest?: string
  fair: {
    graph: { iterations: number; sigmaDeg: number }
    ball: { cell: number; radius: number; sigmaDeg: number; passes: number; tangentShare: number }
  }
}

interface GlbJson {
  asset: { version: string; extras: { voxelwrightFair: FairMark } }
  meshes: { primitives: { attributes: Record<string, number>; indices?: number; material?: number }[] }[]
  accessors: { type: string; count: number; componentType: number; bufferView: number }[]
  bufferViews: { buffer: number; byteOffset: number; byteLength?: number }[]
  [key: string]: unknown
}

{
  // The same blue shoulder crossed the brightness split in both doors.
  // Red optics and neutral trim must not join it.
  const shades = [[12,31,88], [50,125,245], [24,70,170], [50,120,242], [3,4,8], [20,20,20], [82,18,13], [200,200,202]]
  const uv = shades.flatMap((_, i) => [(i + .5) / shades.length, .5])
  const classify = (rgb: number[][], mode: boolean) => paintClasses({ width: rgb.length, height: 1, data: rgb.flatMap(c => [...c, 255]) }, uv, mode)
  const bright = classify(shades, false), panel = classify(shades, true)
  assert.deepEqual([...bright.active], [0,1,0,1,0,0,0,1])
  assert.deepEqual([...panel.active], [1,1,1,1,0,0,0,1])
  assert.equal(panel.joined, 2)
  const neutral = shades.map(([r]) => [r,r,r])
  assert.deepEqual(classify(neutral, true), classify(neutral, false))
  console.log('ok  continuous paint keeps the shadowed shoulder and excludes other pigments and trim')
}

// A closed block with two colours. The second pass on an old bright-only
// GLB must do real work. The same call on a combined one must be a copy.
function block() {
  const pos: number[] = [], uv: number[] = [], norm: number[] = []
  for (let i = 0; i < 8; i++) {
    pos.push(i & 1 ? 2 : -2, i & 2 ? 0.7 : -0.7, i & 4 ? 1 : -1)
    uv.push(i & 4 ? 0.25 : 0.75, 0.1)
    const a = (i & 1 ? 0.03 : -0.03) + (i & 4 ? 0.05 : 0)
    norm.push(Math.sin(a), Math.cos(a), 0)
  }
  const parts = [new Float32Array(pos), new Float32Array(norm), new Float32Array(uv),
    new Uint16Array([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 4, 1, 5, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 5, 3, 7]),
    writePng(2, 1, new Uint8Array([20, 20, 20, 255, 240, 240, 240, 255]))]
  return writeGlb({
    asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    images: [{ bufferView: 4, mimeType: 'image/png' }], textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    accessors: ['VEC3', 'VEC3', 'VEC2', 'SCALAR'].map((type, i) => ({ type, count: i === 3 ? 36 : 8, componentType: i === 3 ? 5123 : 5126, bufferView: i })),
    bufferViews: parts.map(() => ({ buffer: 0 })),
  }, null, new Map(parts.map((a, i) => [i, a])))
}

const dir = mkdtempSync(join(tmpdir(), 'car-fair-'))
try {
  const raw = block()
  const combined = join(dir, 'both.glb')
  assert.throws(() => publishFair(dir, raw), /EISDIR|ENOTDIR|EPERM/)
  assert.equal(existsSync(`${dir}.${process.pid}.part`), false)
  const pose = sourcePose({ long: Math.round(4595 / 25) })
  // @ts-expect-error engine/sf/source-fair.mjs is untyped JS whose `= null` / `= undefined` defaults infer `null | undefined` and `undefined`.
  const { bytes: combBytes } = await fairSourceGlb({ glbBytes: raw, lengthMm: 4595, preflight: true, pose, fair: SOURCE_FAIR_DEFAULTS })
  publishFair(combined, combBytes)
  const { json, bin }: { json: GlbJson; bin: Buffer } = parseGlb(readFileSync(combined))
  assert.equal(verifiedFair(json, bin, 4595).darkVertices, 4)
  assert.throws(() => verifiedFair(json, bin, 4600), /stale/)
  const corrupt = Buffer.from(bin)
  corrupt[0] ^= 1
  assert.throws(() => verifiedFair(json, corrupt, 4595), /damaged/)
  json.asset.extras.voxelwrightFair.fair.graph.iterations++
  assert.throws(() => verifiedFair(json, bin, 4595), /damaged/)
  const { bytes } = await fairSourceGlb({ glbBytes: raw, pose: sourcePose({ long: 184 }) })
  const data = (b: Uint8Array) => { const { json: j, bin: bn } = parseGlb(b); return bodyData(j, bn) }
  assert.notDeepEqual(data(bytes).normalsLocal, data(combBytes).normalsLocal)
  assert.deepEqual(data(raw).local, data(combBytes).local)
  assert.throws(() => parseGlb(raw.subarray(0, raw.length - 1)), /GLB/)
  const shared: { json: GlbJson; bin: Buffer } = parseGlb(raw)
  shared.json.meshes[0].primitives[0].attributes.NORMAL = 0
  assert.throws(() => bodyData(shared.json, shared.bin), /own float VEC3/)
  const bad: { json: GlbJson; bin: Buffer } = parseGlb(raw)
  bad.json.accessors[1].count++
  assert.throws(() => bodyData(bad.json, bad.bin), /NORMAL/)
  const invalid: { json: GlbJson; bin: Buffer } = parseGlb(block())
  invalid.bin.writeUInt16LE(8, invalid.json.bufferViews[3].byteOffset)
  assert.throws(() => bodyData(invalid.json, invalid.bin), /index out of bounds/)
  invalid.bin.writeUInt16LE(0, invalid.json.bufferViews[3].byteOffset)
  invalid.bin.writeFloatLE(NaN, 0)
  assert.throws(() => bodyData(invalid.json, invalid.bin), /invalid position/)
  // Unified single-class combined fairing: verifiedFair accepts valid mark and rejects tampering.
  // @ts-expect-error engine/sf/source-fair.mjs is untyped JS whose `= null` / `= undefined` defaults infer `null | undefined` and `undefined`.
  const { bytes: uniBytes } = await fairSourceGlb({ glbBytes: raw, lengthMm: 4595, preflight: true, unified: true, pose, fair: SOURCE_FAIR_UNIFIED })
  const uGlb: { json: GlbJson; bin: Buffer } = parseGlb(uniBytes)
  const uMark = verifiedFair(uGlb.json, uGlb.bin, 4595)
  assert.equal(uMark.unified, true)
  assert.equal(uMark.darkVertices, 0)
  assert.throws(() => verifiedFair(uGlb.json, uGlb.bin, 4600), /stale/)
  const uTamper = structuredClone(uGlb.json)
  uTamper.asset.extras.voxelwrightFair.unified = false
  assert.throws(() => verifiedFair(uTamper, uGlb.bin, 4595), /damaged/)
  const uTamperIter = structuredClone(uGlb.json)
  uTamperIter.asset.extras.voxelwrightFair.fair.graph.iterations++
  assert.throws(() => verifiedFair(uTamperIter, uGlb.bin, 4595), /damaged/)
  // Contradictory unified marks (even with freshly recomputed digests) must be rejected.
  for (const patch of [{ continuous: true }, { darkVertices: 4 }]) {
    const badMark = { ...uMark, ...patch }
    delete badMark.digest
    const resig = parseGlb(writeGlb(uGlb.json, uGlb.bin, new Map(), badMark))
    assert.throws(() => verifiedFair(resig.json, resig.bin, 4595), /damaged/)
  }
  // Rotated-pose fixture (car length along Z instead of X so wasmBakePose rotates 90° around Y):
  // verify unified fairing converts formerly dark vertices back to GLB-local normal coordinates.
  {
    const rot: { json: GlbJson; bin: Buffer } = parseGlb(raw)
    const rPos = bodyData(rot.json, rot.bin).local
    const rNrm = bodyData(rot.json, rot.bin).normalsLocal
    // Swap X and Z (90° rotation about Y: x' = -z, z' = x) on both positions and normals.
    const posRot = new Float32Array(rPos.length), nrmRot = new Float32Array(rNrm.length)
    for (let i = 0; i < rPos.length; i += 3) {
      posRot[i] = -rPos[i + 2]; posRot[i + 1] = rPos[i + 1]; posRot[i + 2] = rPos[i]
      // Set explicit local +Z normal on every vertex (including the 4 dark vertices) so posed normal points along ±X.
      nrmRot[i] = 0; nrmRot[i + 1] = 0; nrmRot[i + 2] = 1
    }
    const rotBytes = writeGlb(rot.json, rot.bin, new Map([[0, posRot], [1, nrmRot]]))
    // @ts-expect-error engine/sf/source-fair.mjs is untyped JS whose `= null` default infers `lengthMm?: null | undefined`.
    const { bytes: uRotBytes } = await fairSourceGlb({ glbBytes: rotBytes, lengthMm: 4595, pose: sourcePose({ long: 184 }), unified: true })
    const outRotNrm = bodyData(parseGlb(uRotBytes).json, parseGlb(uRotBytes).bin).normalsLocal
    // Every vertex (including formerly dark vertices 0..3) must remain aligned with local +Z, not stuck in posed ±X.
    for (let i = 0; i < outRotNrm.length; i += 3) {
      assert.ok(outRotNrm[i + 2] > 0.99 && Math.abs(outRotNrm[i]) < 0.05,
        `vertex ${i / 3} normal failed GLB-local round-trip: [${outRotNrm.subarray(i, i + 3)}]`)
    }
  }
  console.log('ok  combined and unified fairing, metadata, unchanged positions, malformed meshes')
} finally { rmSync(dir, { recursive: true, force: true }) }

// Dense side envelopes, one-cell samples. Change one thing per failure.
function screen({ skew = 0, lump = 0, closed = false } = {}) {
  const points: number[] = []
  for (const side of [-1, 1]) for (let x = 0; x < 180; x++) {
    const arch = !closed && (Math.abs(x - 36) < 14 || Math.abs(x - 144) < 14)
    for (let y = arch ? 18 : 0; y < 50; y++) {
      const bump = x >= 60 && x < 120 && y % 8 < 4 && x % 8 < 4 ? lump : 0
      points.push(x, y, 45 + side * (38 + bump + (side > 0 ? skew : 0)))
    }
  }
  return scanPanels(points, [180, 50, 90])
}
assert.deepEqual(screen().warnings, [])
assert.doesNotThrow(() => rejectPanels(screen()))
assert.throws(() => rejectPanels(screen({ skew: 2 })), /asymmetric/)
assert.throws(() => rejectPanels(screen({ lump: 1 })), /lumps/)
assert.throws(() => rejectPanels(screen({ closed: true })), /closed front/)
assert.doesNotThrow(() => rejectPanels(scanPanels([], [180, 50, 90])))
assert.match(screen({ skew: 2 }).warnings.join(), /asymmetric/)
assert.match(screen({ lump: 1 }).warnings.join(), /lumps/)
assert.equal(screen({ closed: true }).warnings.filter((w) => w.includes('closed')).length, 4)
assert.equal(thinProtrusions({ near: { ratio: 0.2, reach: 3 }, far: { ratio: 0.2, reach: 1 } }).length, 1)
console.log('ok  asymmetric panels, lumps, closed arches and blade mirrors')

// Two oppositely wound panel grids. Smooth interiors are slightly offset.
// A ridge, colour boundary and open borders stay fixed.
const side = 48, count = side ** 2, indices: number[] = [], pos: number[] = [], norm: number[] = [], classes: number[] = []
for (let s = 0; s < 2; s++) for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
  const i = pos.length / 3
  pos.push(x * 0.25, y * 0.25, s ? 12.04 : 4)
  const a = x === 10 ? 0.8 : (x % 2 ? 0.01 : -0.01)
  norm.push(Math.sin(a), 0, (s ? 1 : -1) * Math.cos(a))
  classes.push(+(x >= 20))
  if (x && y) {
    const q = [i - side - 1, i - side, i, i - side - 1, i, i - 1]
    indices.push(...(s ? q : q.reverse()))
  }
}
const opts = { positions: Float32Array.from(pos), normals: Float32Array.from(norm), classes: Uint8Array.from(classes),
  indices: Uint32Array.from(indices), midZ: 8, fair: SOURCE_FAIR_DEFAULTS }
const one = await filterSource({ ...opts, workers: 1 }), many = await filterSource({ ...opts, workers: 4 })
assert.deepEqual(one.positions, many.positions)
assert.deepEqual(one.normals, many.normals)
const movement = checkMovement(opts.positions, one.positions, indices, 25)
assert.ok(movement.moved > count && movement.maxMm < 0.5)
const z = (x: number) => 3 * (side * 22 + x) + 2
// `opts.midZ` is 8 (non-zero), so `filterSource` always returns a Float32Array `positions`.
for (const x of [0, 9, 10, 11, 19, 20, 47]) assert.equal(one.positions![z(x)], opts.positions[z(x)])
assert.ok(one.normals[z(10) - 2] > 0.6 && Math.abs(one.normals[z(30) - 2]) < 0.005)
assert.ok(Math.abs(one.positions![z(30)] + one.positions![z(30) + count * 3] - 16) < 0.03)
// Remove the opposite panel. A flat unsupported panel must stay where
// it is, but a local bump should move toward its neighbours' tangent planes.
const bump = opts.positions.slice(0, 3 * count)
bump[z(32)] += 0.012
const solo = await filterSource({ ...opts, positions: bump, indices: opts.indices.slice(0, indices.length / 2),
  classes: opts.classes.slice(0, count), normals: opts.normals.slice(0, 3 * count) })
assert.ok(solo.positions![z(32)] < bump[z(32)] - 0.002 && solo.positions![z(32)] >= 4)
assert.ok(Math.abs(solo.positions![z(37)] - 4) < 1e-5)
const moved = one.positions!.slice()
moved[z(30)] += 0.1
assert.throws(() => checkMovement(opts.positions, moved, indices, 25), /moved vertex/)
assert.throws(() => checkMovement([0,0,0, 1,0,0, 0,1,0], [0,0,0, 0,1,0, 1,0,0], [0,1,2], 0.1), /folded/)
console.log('ok  deterministic workers, local symmetry, creases, class boundaries, displacement and face guards')

// Curved bumper panel with shadow transition + genuine 35° character crease (#1970):
// default g60/5 + Otsu class wall creates terraced cliff steps across smooth curvature,
// while SOURCE_FAIR_UNIFIED (single class g10/10 + b12 p2) creates zero cliffs and retains the real crease.
{
  const nx = 40, ny = 24, n = nx * ny
  const p = new Float32Array(n * 3), nrm = new Float32Array(n * 3)
  const splitCls = new Uint8Array(n), unifiedCls = new Uint8Array(n).fill(1)
  const idx: number[] = []
  const R = 14.0
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const i = y * nx + x
    // Smooth arc turning ~4.4°/step for x in 0..29, then a sharp 35° character crease at x >= 30.
    const baseAng = x < 30 ? (x - 15) * (4.4 * Math.PI / 180) : (14 * 4.4 + 35 + (x - 30) * 1.5) * Math.PI / 180
    // Slight deterministic micro-ripple (~1.6°) like a generated mesh.
    const ripple = (x < 29 && x > 1) ? (((x + y) & 1) ? 0.028 : -0.028) : 0
    const ang = baseAng + ripple
    p[i * 3] = x < 30 ? R * Math.sin((x - 15) * (4.4 * Math.PI / 180)) : R * Math.sin(14 * 4.4 * Math.PI / 180) + (x - 29) * 0.9
    p[i * 3 + 1] = y * 0.35
    p[i * 3 + 2] = x < 30 ? R * Math.cos((x - 15) * (4.4 * Math.PI / 180)) : R * Math.cos(14 * 4.4 * Math.PI / 180) - (x - 29) * 0.65
    nrm[i * 3] = Math.sin(ang)
    nrm[i * 3 + 1] = 0
    nrm[i * 3 + 2] = Math.cos(ang)
    splitCls[i] = x >= 15 ? 1 : 0 // Otsu shadow line across curved bumper
    if (x && y) {
      idx.push(i - nx - 1, i - nx, i, i - nx - 1, i, i - 1)
    }
  }
  const indicesU32 = Uint32Array.from(idx)
  const deg = (arr, a, b) => {
    const dot = Math.max(-1, Math.min(1, arr[a * 3] * arr[b * 3] + arr[a * 3 + 1] * arr[b * 3 + 1] + arr[a * 3 + 2] * arr[b * 3 + 2]))
    return Math.acos(dot) * 180 / Math.PI
  }
  const measure = (outNrm) => {
    let createdCliffs = 0, maxSmoothStep = 0
    const yMid = 12
    for (let x = 2; x < 27; x++) {
      const a = yMid * nx + x, b = a + 1
      const rawStep = deg(nrm, a, b), outStep = deg(outNrm, a, b)
      maxSmoothStep = Math.max(maxSmoothStep, outStep)
      if (rawStep < 9.0 && outStep > 11.0) createdCliffs++
    }
    const creaseRaw = deg(nrm, yMid * nx + 29, yMid * nx + 30)
    const creaseOut = deg(outNrm, yMid * nx + 29, yMid * nx + 30)
    return { createdCliffs, maxSmoothStep, creaseKeep: creaseOut / creaseRaw }
  }
  const defRes = await filterSource({ positions: p, normals: nrm, indices: indicesU32, classes: splitCls, fair: SOURCE_FAIR_DEFAULTS, workers: 1 })
  const uniRes = await filterSource({ positions: p, normals: nrm, indices: indicesU32, classes: unifiedCls, fair: SOURCE_FAIR_UNIFIED, workers: 1 })
  const defM = measure(defRes.normals), uniM = measure(uniRes.normals)
  assert.ok(defM.createdCliffs >= 1, `expected default g60/5+split to terrace smooth arc, got ${JSON.stringify(defM)}`)
  assert.equal(uniM.createdCliffs, 0, `expected unified fairing to create zero cliffs, got ${JSON.stringify(uniM)}`)
  assert.ok(uniM.maxSmoothStep < 7.5, `expected smooth arc steps < 7.5°, got ${uniM.maxSmoothStep.toFixed(2)}°`)
  assert.ok(uniM.creaseKeep > 0.85, `expected unified fairing to retain >85% of 35° crease, got ${(uniM.creaseKeep * 100).toFixed(1)}%`)
  console.log(`ok  unified fairing removes curved-panel terracing (cliffs ${defM.createdCliffs} -> ${uniM.createdCliffs}, maxStep ${defM.maxSmoothStep.toFixed(1)}° -> ${uniM.maxSmoothStep.toFixed(1)}°, crease ${(uniM.creaseKeep * 100).toFixed(0)}%)`)
}

// End-to-end integration test through fairSourceGlb(..., { unified: true }): pure UV-seam splits
// (including -0.0/+0.0) on a curved panel must scatter identical normals to distinct output vertices
// instead of tearing a seam cliff, while an intentional 60° hard-edge split stays separate (#1970).
{
  const nx = 16, ny = 8, splitX = 8
  const posArr: number[] = [], nrmArr: number[] = [], uvArr: number[] = [], idxArr: number[] = []
  const leftGrid: number[][] = [], rightGrid: number[][] = []
  const addVert = (x: number, y: number, sideSign: number, negZero = false) => {
    const ang = (x - splitX) * (5.5 * Math.PI / 180)
    const id = posArr.length / 3
    // Car-proportioned arch along X (longest axis ~4.6 units), Y up (~1.4 units), Z width (~1.9 units).
    const px = negZero && x === splitX ? -0.0 : 2.3 * Math.sin(ang)
    const py = (y / (ny - 1) - 0.5) * 1.4
    const pz = sideSign * (0.35 + 0.60 * Math.cos(ang))
    posArr.push(px, py, pz)
    const nxv = Math.sin(ang), nzv = sideSign * Math.cos(ang)
    const nl = Math.hypot(nxv, nzv)
    nrmArr.push(nxv / nl, 0, nzv / nl)
    uvArr.push(0.75, 0.5)
    return id
  }
  for (let y = 0; y < ny; y++) {
    const lrow: number[] = [], rrow: number[] = []
    for (let x = 0; x <= splitX; x++) lrow.push(addVert(x, y, 1, false))
    for (let x = splitX; x < nx; x++) rrow.push(addVert(x, y, 1, true))
    leftGrid.push(lrow); rightGrid.push(rrow)
  }
  for (let y = 1; y < ny; y++) {
    for (let x = 1; x <= splitX; x++) {
      idxArr.push(leftGrid[y - 1][x - 1], leftGrid[y - 1][x], leftGrid[y][x], leftGrid[y - 1][x - 1], leftGrid[y][x], leftGrid[y][x - 1])
    }
    for (let x = 1; x < nx - splitX; x++) {
      idxArr.push(rightGrid[y - 1][x - 1], rightGrid[y - 1][x], rightGrid[y][x], rightGrid[y - 1][x - 1], rightGrid[y][x], rightGrid[y][x - 1])
    }
  }
  // Mirror panel on -Z plus top/bottom/end caps so the mesh is a closed solid volume for wasmBakePose.
  const mGrid: number[][] = []
  for (let y = 0; y < ny; y++) {
    const row: number[] = []
    for (let x = 0; x < nx; x++) row.push(addVert(x, y, -1, false))
    mGrid.push(row)
  }
  for (let y = 1; y < ny; y++) for (let x = 1; x < nx; x++) {
    idxArr.push(mGrid[y - 1][x - 1], mGrid[y][x], mGrid[y - 1][x], mGrid[y - 1][x - 1], mGrid[y][x - 1], mGrid[y][x])
  }
  // Outward-wound top (+Y), bottom (-Y), rear (-X) and front (+X) caps closing the solid box into one
  // edge-connected component (left cap shares L, right cap shares R, both meet M cleanly).
  for (let x = 1; x <= splitX; x++) {
    idxArr.push(leftGrid[ny - 1][x - 1], leftGrid[ny - 1][x], mGrid[ny - 1][x], leftGrid[ny - 1][x - 1], mGrid[ny - 1][x], mGrid[ny - 1][x - 1])
    idxArr.push(leftGrid[0][x - 1], mGrid[0][x - 1], mGrid[0][x], leftGrid[0][x - 1], mGrid[0][x], leftGrid[0][x])
  }
  for (let x = splitX + 1; x < nx; x++) {
    const r0 = x - 1 - splitX, r1 = x - splitX
    idxArr.push(rightGrid[ny - 1][r0], rightGrid[ny - 1][r1], mGrid[ny - 1][x], rightGrid[ny - 1][r0], mGrid[ny - 1][x], mGrid[ny - 1][x - 1])
    idxArr.push(rightGrid[0][r0], mGrid[0][x - 1], mGrid[0][x], rightGrid[0][r0], mGrid[0][x], rightGrid[0][r1])
  }
  for (let y = 1; y < ny; y++) {
    // Rear (-X): (+Y) x (-Z) = -X (outward)
    idxArr.push(leftGrid[y - 1][0], leftGrid[y][0], mGrid[y][0], leftGrid[y - 1][0], mGrid[y][0], mGrid[y - 1][0])
    // Front (+X): (-Z) x (+Y) = +X (outward)
    const rx = nx - 1 - splitX
    idxArr.push(rightGrid[y - 1][rx], mGrid[y - 1][nx - 1], mGrid[y][nx - 1], rightGrid[y - 1][rx], mGrid[y][nx - 1], rightGrid[y][rx])
  }
  // Duplicate one top-edge vertex with a +Y normal (90° off the side normal) on a top cap triangle to test hard-edge preservation.
  const hardA = leftGrid[ny - 1][3]
  const hardB = posArr.length / 3
  posArr.push(posArr[hardA * 3], posArr[hardA * 3 + 1], posArr[hardA * 3 + 2])
  nrmArr.push(0, 1, 0)
  uvArr.push(0.75, 0.5)
  // Swap hardA -> hardB on the top cap triangle adjacent to x=3..4 so the mesh stays valid manifold.
  const topTriStart = ((ny - 1) * (nx - 1) * 2 + (ny - 1) * (nx - 1)) * 6 // scan for first top tri containing hardA
  let replacedHard = false
  for (let t = 0; t < idxArr.length; t += 3) {
    if (idxArr[t] === hardA && idxArr[t + 1] === leftGrid[ny - 1][4] && idxArr[t + 2] === mGrid[ny - 1][4]) {
      idxArr[t] = hardB
      replacedHard = true
      break
    }
  }
  assert.equal(replacedHard, true)
  const pF32 = Float32Array.from(posArr), nF32 = Float32Array.from(nrmArr), uvF32 = Float32Array.from(uvArr), idxU32 = Uint32Array.from(idxArr)
  const nVerts = pF32.length / 3
  const parts = [pF32, nF32, uvF32, idxU32, writePng(2, 1, new Uint8Array([20, 20, 20, 255, 240, 240, 240, 255]))]
  const seamGlb = writeGlb({
    asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    images: [{ bufferView: 4, mimeType: 'image/png' }], textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    accessors: ['VEC3', 'VEC3', 'VEC2', 'SCALAR'].map((type, i) => ({
      type, count: i === 3 ? idxU32.length : nVerts, componentType: i === 3 ? 5125 : 5126, bufferView: i,
    })),
    bufferViews: parts.map(() => ({ buffer: 0 })),
  }, null, new Map(parts.map((a, i) => [i, a])))
  const degPair = (arr, a, b) => Math.acos(Math.max(-1, Math.min(1, arr[a * 3] * arr[b * 3] + arr[a * 3 + 1] * arr[b * 3 + 1] + arr[a * 3 + 2] * arr[b * 3 + 2]))) * 180 / Math.PI
  const idxL = leftGrid[4][splitX], idxR = rightGrid[4][0]
  assert.notEqual(idxL, idxR, 'seam test must check two distinct output vertex indices')
  // Control: direct unwelded filterSource tears a cliff across the UV seam.
  const rawSplitRes = await filterSource({ positions: pF32, normals: nF32, indices: idxU32, classes: new Uint8Array(nVerts).fill(1), fair: SOURCE_FAIR_UNIFIED, workers: 1 })
  const rawSeamJump = degPair(rawSplitRes.normals, idxL, idxR)
  assert.ok(rawSeamJump > 2.5, `expected unwelded UV seam to tear a >2.5° normal cliff, got ${rawSeamJump.toFixed(2)}°`)
  // Production integration: fairSourceGlb(..., { unified: true }) must weld and scatter identical normals to idxL & idxR,
  // while keeping hardA & hardB distinct.
  // @ts-expect-error engine/sf/source-fair.mjs is untyped JS whose `= null` default infers `lengthMm?: null | undefined`.
  const { bytes: uniBytes } = await fairSourceGlb({ glbBytes: seamGlb, pose: sourcePose({ long: 184 }), lengthMm: 4595, unified: true })
  const { json: uJson, bin: uBin } = parseGlb(uniBytes)
  const outNormals = bodyData(uJson, uBin).normalsLocal
  const weldedSeamDiff = Math.hypot(
    outNormals[idxL * 3] - outNormals[idxR * 3],
    outNormals[idxL * 3 + 1] - outNormals[idxR * 3 + 1],
    outNormals[idxL * 3 + 2] - outNormals[idxR * 3 + 2],
  )
  const hardEdgeGap = degPair(outNormals, hardA, hardB)
  assert.ok(weldedSeamDiff < 1e-6, `expected fairSourceGlb unified output to scatter identical normals across UV seam, got L2 diff ${weldedSeamDiff}`)
  assert.ok(hardEdgeGap > 45.0, `expected intentional hard-edge split to remain separate, got ${hardEdgeGap.toFixed(1)}°`)
  // Also verify weldUvSplits directly on -0.0 vs +0.0 and hard-edge separation.
  const weld = weldUvSplits(pF32, nF32, idxU32)
  assert.equal(weld.welded, true)
  assert.equal(weld.remap[idxL], weld.remap[idxR])
  assert.notEqual(weld.remap[hardA], weld.remap[hardB])
  console.log(`ok  fairSourceGlb unified UV-seam welding removes seam cliff (${rawSeamJump.toFixed(1)}° -> L2 ${weldedSeamDiff.toExponential(1)}, hard edge ${hardEdgeGap.toFixed(1)}° kept separate)`)
}
