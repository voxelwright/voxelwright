// Offline unit and contract tests for engine/factory/sculpt/sf-verify.mjs (#2213).
// Run with: node --test engine/factory/sculpt/test_sf_verify.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildFullPlan,
  buildGate1Plan,
  packGlbChunks,
  parseGlbChunks,
  parseSfVerifyArgs,
  patchGlbPaintCoat,
  readGlbTriangles,
  rotatePointAroundAxis,
  runDriverFitCheck,
  runFullVerify,
  runGate1,
  sha256Buffer,
  shouldRouteThroughHeavyQueue,
  steeringGripPoints,
  validateRigSpec,
} from './sf-verify.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, 'sf-verify.mjs')

// ── Synthetic GLB Builder for Positive & Negative Controls ────────────────────

function buildQuad(pts, norm) {
  const pos = pts.flat()
  const nrm = [...norm, ...norm, ...norm, ...norm]
  const uv = [0, 0, 1, 0, 1, 1, 0, 1]
  const idx = [0, 1, 2, 0, 2, 3]
  return { pos, nrm, uv, idx }
}

/** Builds a triangulated torus-like steering rim ring centered at `pivot` perpendicular to `axis`. */
function buildSteeringRimRing(pivot, axis, radiusM = 0.17, tubeR = 0.016, segs = 24) {
  const al = Math.hypot(axis[0], axis[1], axis[2]) || 1
  const k = axis.map((v) => v / al)
  let side = [k[1] * 0 - k[2] * 1, k[2] * 0 - k[0] * 0, k[0] * 1 - k[1] * 0]
  const sl = Math.hypot(side[0], side[1], side[2]) || 1
  side = side.map((v) => v / sl)
  if (side[2] < 0) side = side.map((v) => -v)
  const up = [
    side[1] * k[2] - side[2] * k[1],
    side[2] * k[0] - side[0] * k[2],
    side[0] * k[1] - side[1] * k[0],
  ]
  const pos = []
  const nrm = []
  const uv = []
  const idx = []
  const ringVerts = 6
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2
    const ca = Math.cos(a), sa = Math.sin(a)
    const radial = [side[0] * ca + up[0] * sa, side[1] * ca + up[1] * sa, side[2] * ca + up[2] * sa]
    const cx = pivot[0] + radial[0] * radiusM
    const cy = pivot[1] + radial[1] * radiusM
    const cz = pivot[2] + radial[2] * radiusM
    for (let j = 0; j < ringVerts; j++) {
      const b = (j / ringVerts) * Math.PI * 2
      const cb = Math.cos(b), sb = Math.sin(b)
      const nx = radial[0] * cb + k[0] * sb
      const ny = radial[1] * cb + k[1] * sb
      const nz = radial[2] * cb + k[2] * sb
      pos.push(cx + nx * tubeR, cy + ny * tubeR, cz + nz * tubeR)
      nrm.push(nx, ny, nz)
      uv.push(i / segs, j / ringVerts)
    }
  }
  for (let i = 0; i < segs; i++) {
    const nextI = (i + 1) % segs
    for (let j = 0; j < ringVerts; j++) {
      const nextJ = (j + 1) % ringVerts
      const v00 = i * ringVerts + j
      const v10 = nextI * ringVerts + j
      const v11 = nextI * ringVerts + nextJ
      const v01 = i * ringVerts + nextJ
      idx.push(v00, v10, v11, v00, v11, v01)
    }
  }
  return { pos, nrm, uv, idx }
}

/**
 * Builds a valid glTF 2.0 binary GLB with exterior paint, glass, doors, wheels,
 * steering leather rim, accelerator & brake pedal quads, and roof headliner.
 */
function buildSyntheticCarGlb({
  steeringPivot = [0.42, 0.80, -0.38],
  steeringAxis = [-0.92, 0.39, 0],
  steeringRadius = 0.17,
  accelFaceX = 0.815,
  accelYRange = [0.22, 0.36],
  accelZRange = [-0.26, -0.18],
  brakeFaceX = 0.825,
  brakeYRange = [0.24, 0.36],
  brakeZRange = [-0.40, -0.32],
  roofY = 1.40,
  includeRoof = true,
  includeAccel = true,
  paintOnlyGlass = false,
} = {}) {
  const chunks = []
  let byteOffset = 0
  const bufferViews = []
  const accessors = []

  const pushBuf = (typed, target, componentType, type, count, min, max) => {
    const pad = (4 - (byteOffset % 4)) % 4
    if (pad) { chunks.push(Buffer.alloc(pad)); byteOffset += pad }
    const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength)
    chunks.push(bytes)
    const bv = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength, target })
    byteOffset += bytes.byteLength
    const acc = accessors.length
    accessors.push({ bufferView: bv, componentType, count, type, ...(min ? { min, max } : {}) })
    return acc
  }

  const meshes = []
  const nodes = []
  const rootNodes = []
  const addGeoNode = (name, geo, matIdx, { translation } = {}) => {
    const pos = new Float32Array(geo.pos)
    const nrm = new Float32Array(geo.nrm)
    const uv = new Float32Array(geo.uv)
    const idx = new Uint16Array(geo.idx)
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < pos.length; i += 3) {
      for (let d = 0; d < 3; d++) {
        min[d] = Math.min(min[d], pos[i + d])
        max[d] = Math.max(max[d], pos[i + d])
      }
    }
    const meshIdx = meshes.length
    meshes.push({
      name,
      primitives: [{
        attributes: {
          POSITION: pushBuf(pos, 34962, 5126, 'VEC3', pos.length / 3, min, max),
          NORMAL: pushBuf(nrm, 34962, 5126, 'VEC3', nrm.length / 3),
          TEXCOORD_0: pushBuf(uv, 34962, 5126, 'VEC2', uv.length / 2),
        },
        indices: pushBuf(idx, 34963, 5123, 'SCALAR', idx.length),
        material: matIdx,
      }],
    })
    const nodeIdx = nodes.length
    nodes.push({ name, mesh: meshIdx, ...(translation ? { translation } : {}) })
    rootNodes.push(nodeIdx)
    return nodeIdx
  }

  const materials = paintOnlyGlass
    ? [
        { name: 'Solar_Glass', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.15, 0.2, 0.5], roughnessFactor: 0.05 }, extensions: { KHR_materials_transmission: { transmissionFactor: 0.7 } } },
        { name: 'Tire_Rubber', pbrMetallicRoughness: { baseColorFactor: [0.05, 0.05, 0.05, 1], roughnessFactor: 0.85 } },
      ]
    : [
        { name: 'Body_Paint_Clearcoat', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.12, 0.1, 1], metallicFactor: 0.5, roughnessFactor: 0.25 } },
        { name: 'Solar_Glass', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.15, 0.2, 0.5], roughnessFactor: 0.05 }, extensions: { KHR_materials_transmission: { transmissionFactor: 0.7 } } },
        { name: 'Interior.SteeringHide', extras: { vwRole: 'cabin' }, pbrMetallicRoughness: { baseColorFactor: [0.08, 0.08, 0.09, 1], roughnessFactor: 0.55 } },
        { name: 'Interior.PedalPad', extras: { vwRole: 'cabin' }, pbrMetallicRoughness: { baseColorFactor: [0.12, 0.12, 0.13, 1], roughnessFactor: 0.6 } },
        { name: 'Interior.Headliner', extras: { vwRole: 'cabin' }, pbrMetallicRoughness: { baseColorFactor: [0.18, 0.18, 0.19, 1], roughnessFactor: 0.9 } },
        { name: 'Tire_Rubber', pbrMetallicRoughness: { baseColorFactor: [0.05, 0.05, 0.05, 1], roughnessFactor: 0.85 } },
      ]

  const mPaint = 0
  const mGlass = paintOnlyGlass ? 0 : 1
  const mRim = paintOnlyGlass ? 1 : 2
  const mPedal = paintOnlyGlass ? 1 : 3
  const mRoof = paintOnlyGlass ? 1 : 4
  const mTire = paintOnlyGlass ? 1 : 5

  // Exterior body shell spanning 4.70 m x 1.44 m x 2.02 m
  addGeoNode('Body_Shell', buildQuad([[-2.35, 0.22, -1.01], [2.35, 0.22, -1.01], [2.35, 0.88, 1.01], [-2.35, 0.88, 1.01]], [0, 1, 0]), mPaint)
  addGeoNode('Glass_Windshield', buildQuad([[0.95, 0.90, -0.68], [0.95, 0.90, 0.68], [0.25, 1.38, 0.58], [0.25, 1.38, -0.58]], [0.6, 0.8, 0]), mGlass)

  // Doors
  addGeoNode('Door_FL', buildQuad([[0.85, 0.30, -0.96], [-0.45, 0.30, -0.96], [-0.45, 0.92, -0.96], [0.85, 0.92, -0.96]], [0, 0, -1]), mPaint)
  addGeoNode('Door_FR', buildQuad([[0.85, 0.30, 0.96], [-0.45, 0.30, 0.96], [-0.45, 0.92, 0.96], [0.85, 0.92, 0.96]], [0, 0, 1]), mPaint)

  // 4 Wheels
  for (const [tag, x, z] of [['FL', 1.45, -0.82], ['FR', 1.45, 0.82], ['RL', -1.40, -0.82], ['RR', -1.40, 0.82]]) {
    addGeoNode(`Wheel_${tag}`, buildQuad([[-0.35, -0.35, 0], [0.35, -0.35, 0], [0.35, 0.35, 0], [-0.35, 0.35, 0]], [0, 0, Math.sign(z)]), mTire, { translation: [x, 0.35, z] })
  }

  // Steering wheel leather rim
  const rimGeo = buildSteeringRimRing(steeringPivot, steeringAxis, steeringRadius, 0.016, 24)
  addGeoNode('Cabin.Steering', rimGeo, mRim)

  // Accelerator pedal face (vertical pad at accelFaceX facing -X toward driver)
  if (includeAccel) {
    addGeoNode(
      'Cabin.Pedal.Accelerator',
      buildQuad(
        [
          [accelFaceX, accelYRange[0], accelZRange[0]],
          [accelFaceX, accelYRange[0], accelZRange[1]],
          [accelFaceX, accelYRange[1], accelZRange[1]],
          [accelFaceX, accelYRange[1], accelZRange[0]],
        ],
        [-1, 0, 0],
      ),
      mPedal,
    )
  }

  // Brake pedal face
  addGeoNode(
    'Cabin.Pedal.Brake',
    buildQuad(
      [
        [brakeFaceX, brakeYRange[0], brakeZRange[0]],
        [brakeFaceX, brakeYRange[0], brakeZRange[1]],
        [brakeFaceX, brakeYRange[1], brakeZRange[1]],
        [brakeFaceX, brakeYRange[1], brakeZRange[0]],
      ],
      [-1, 0, 0],
    ),
    mPedal,
  )

  // Roof headliner quad above driver
  if (includeRoof) {
    addGeoNode(
      'Interior.Headliner',
      buildQuad(
        [
          [-0.85, roofY, -0.65],
          [0.45, roofY, -0.65],
          [0.45, roofY, 0.65],
          [-0.85, roofY, 0.65],
        ],
        [0, -1, 0],
      ),
      mRoof,
    )
  }

  const bin = Buffer.concat(chunks)
  return packGlbChunks({
    asset: { version: '2.0', generator: 'test-sf-verify' },
    scene: 0,
    scenes: [{ name: 'SyntheticCar', nodes: rootNodes }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials,
    nodes,
  }, bin)
}

function makeCleanSpec(overrides = {}) {
  const base = {
    id: 'test_coupe',
    axes: { forward: '+X', up: '+Y', right: '+Z' },
    driver: {
      seatHip: [0.02, 0.48, -0.38],
      animOrigin: [0.12, 0.28, -0.38],
      eye: [-0.12, 1.12, -0.38],
      headTop: [-0.12, 1.24, -0.38],
      ankles: {
        left: [0.50, 0.30, -0.52],
        right: [0.59, 0.30, -0.22],
      },
      // Horizontal sole (pitch=0): right shoe extends X = 0.59 + 0.215 = 0.805 m -> 10 mm clear of pedal at X=0.815 m!
      shoePitch: [0, 0],
      shoeSizeMeters: [0.275, 0.092, 0.098],
    },
    steering: {
      node: 'Cabin.Steering',
      rimMaterials: ['Interior.SteeringHide'],
      pivot: [0.42, 0.80, -0.38],
      axis: [-0.92, 0.39, 0],
      radiusMeters: 0.17,
      gripOffsetMeters: 0,
      gripAngleRad: 0.25,
    },
    pedals: {
      accelerator: {
        node: 'Cabin.Pedal.Accelerator',
        materials: ['Interior.PedalPad'],
        // Top-hung pivot at y=0.48; +Z rotation swings bottom of pedal FORWARD (+X, away from driver) when pressed.
        pivot: [0.815, 0.48, -0.22],
        axis: [0, 0, 1],
        maxTravelRad: 0.32,
      },
      brake: {
        node: 'Cabin.Pedal.Brake',
        materials: ['Interior.PedalPad'],
        pivot: [0.825, 0.48, -0.36],
        axis: [0, 0, 1],
        maxTravelRad: 0.24,
      },
    },
    roof: {
      node: 'Interior.Headliner',
      materials: ['Interior.Headliner'],
    },
    doors: {
      fl: { node: 'Door_FL', pivot: [0.85, 0.55, -0.96], axis: [0, 1, 0], openRadians: 1.1 },
      fr: { node: 'Door_FR', pivot: [0.85, 0.55, 0.96], axis: [0, 1, 0], openRadians: 1.1 },
    },
    wheels: {
      fl: { node: 'Wheel_FL', pivot: [1.45, 0.35, -0.82], radiusMeters: 0.35 },
      fr: { node: 'Wheel_FR', pivot: [1.45, 0.35, 0.82], radiusMeters: 0.35 },
      rl: { node: 'Wheel_RL', pivot: [-1.40, 0.35, -0.82], radiusMeters: 0.35 },
      rr: { node: 'Wheel_RR', pivot: [-1.40, 0.35, 0.82], radiusMeters: 0.35 },
    },
  }
  return structuredClone({ ...base, ...overrides })
}

// ── 1. CLI Argument Validation & Heavy Queue Routing ──────────────────────────

test('parseSfVerifyArgs validates --gate1, --full, --check-driver, and rejects malformed inputs', () => {
  assert.equal(parseSfVerifyArgs(['--help']).help, true)

  const g1 = parseSfVerifyArgs(['--gate1', 'ext.glb', '--out', '/tmp/out'])
  assert.equal(g1.mode, 'gate1')
  assert.equal(g1.paint, 'mirror')
  assert.equal(g1.gate1, 'ext.glb')
  assert.equal(g1.out, '/tmp/out')

  const g1Silver = parseSfVerifyArgs(['--gate1=ext.glb', '--paint=silver', '--dry-run'])
  assert.equal(g1Silver.paint, 'silver')
  assert.equal(g1Silver.dryRun, true)

  const full = parseSfVerifyArgs(['--full', 'pkg/', '--spec', 'rig.json', '--out', '/tmp/full', '--night', '--skip-gpu'])
  assert.equal(full.mode, 'full')
  assert.equal(full.paint, 'authored')
  assert.equal(full.night, true)
  assert.equal(full.skipGpu, true)

  const drv = parseSfVerifyArgs(['--check-driver', 'car.glb', '--spec', 'rig.json'])
  assert.equal(drv.mode, 'check-driver')
  assert.equal(drv.checkDriverTarget, 'car.glb')

  assert.throws(() => parseSfVerifyArgs([]), /Specify a mode/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb', '--full', 'b.glb', '--spec', 'r.json', '--out', 'o']), /not both/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb']), /requires --out/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb', '--out', 'o', '--paint', 'neon']), /Invalid --paint/)
  assert.throws(() => parseSfVerifyArgs(['--full', 'a.glb', '--out', 'o']), /requires --spec/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb', '--out', 'o', '--viewport', '100,100']), /Invalid --viewport/)
  assert.throws(() => parseSfVerifyArgs(['--bogus']), /Unknown option/)
})

test('shouldRouteThroughHeavyQueue routes GPU work through heavy.mjs and avoids double-queueing', () => {
  const g1 = parseSfVerifyArgs(['--gate1', 'ext.glb', '--out', '/tmp/out'])
  assert.equal(shouldRouteThroughHeavyQueue(g1, {}), true)
  assert.equal(shouldRouteThroughHeavyQueue({ ...g1, noQueue: true }, {}), false)
  assert.equal(shouldRouteThroughHeavyQueue({ ...g1, dryRun: true }, {}), false)
  assert.equal(shouldRouteThroughHeavyQueue(g1, { ENGINE_TURN: '1' }), false)
  assert.equal(shouldRouteThroughHeavyQueue(g1, { VW_IN_HEAVY_QUEUE: '1' }), false)

  const fullSkip = parseSfVerifyArgs(['--full', 'pkg', '--spec', 'r.json', '--out', '/tmp/o', '--skip-gpu'])
  assert.equal(shouldRouteThroughHeavyQueue(fullSkip, {}), false)

  const drv = parseSfVerifyArgs(['--check-driver', 'a.glb', '--spec', 'r.json'])
  assert.equal(shouldRouteThroughHeavyQueue(drv, {}), false)
})

// ── 2. Plan Generation, Paint Check-Coat Patching & SHA-256 Provenance ────────

test('buildGate1Plan and buildFullPlan generate required fixed SF and studio frames', () => {
  const bounds = { min: [-2.35, 0, -1.01], max: [2.35, 1.44, 1.01], size: [4.7, 1.44, 2.02] }
  const g1 = buildGate1Plan(bounds, { paint: 'mirror' })
  assert.deepEqual(
    g1.shots.map((s) => s.file),
    ['gate1-front34.png', 'gate1-side-flank.png', 'gate1-rear34.png', 'gate1-rear-shoulder.png', 'gate1-swatch.png'],
  )
  assert.equal(g1.shots.filter((s) => s.env === 'city').length, 4)
  assert.equal(g1.shots.filter((s) => s.env === 'podium').length, 1)

  const spec = validateRigSpec(makeCleanSpec()).normalized
  const fDay = buildFullPlan(bounds, spec, { night: false })
  assert.deepEqual(
    fDay.shots.map((s) => s.file),
    ['tier-L0.png', 'detail-side.png', 'detail-rear.png', 'cabin-driving.png', 'driver-door-full.png', 'detail-window.png'],
  )
  assert.ok(fDay.shots.find((s) => s.name === 'driver-door-full').doors[0] > 0.5)

  const fNight = buildFullPlan(bounds, spec, { night: true })
  assert.equal(fNight.shots.length, 9)
  assert.ok(fNight.shots.some((s) => s.file === 'night-front.png' && s.hour === 22.5 && s.lamps.head > 0))
  assert.ok(fNight.shots.some((s) => s.file === 'night-rear.png' && s.lamps.brake > 0))
  assert.ok(fNight.shots.some((s) => s.file === 'night-cabin.png'))
})

test('patchGlbPaintCoat applies mirror and silver check coats while preserving BIN bytes verbatim', () => {
  const glb = buildSyntheticCarGlb()
  const orig = parseGlbChunks(glb)
  const origSha = sha256Buffer(glb)

  const authored = patchGlbPaintCoat(glb, 'authored')
  assert.equal(authored.sha256, origSha)
  assert.deepEqual(authored.patchedMaterials, [])

  const mirror = patchGlbPaintCoat(glb, 'mirror')
  assert.notEqual(mirror.sha256, origSha)
  assert.deepEqual(mirror.patchedMaterials, ['Body_Paint_Clearcoat'])
  const parsedMirror = parseGlbChunks(mirror.bytes)
  assert.deepEqual(parsedMirror.bin, orig.bin, 'BIN geometry chunk must stay byte-identical')
  assert.equal(parsedMirror.gltf.materials[0].pbrMetallicRoughness.metallicFactor, 0.98)
  assert.equal(parsedMirror.gltf.materials[0].pbrMetallicRoughness.roughnessFactor, 0.035)
  assert.equal(parsedMirror.gltf.materials[0].extensions.KHR_materials_clearcoat.clearcoatFactor, 1.0)
  // Glass & rubber stay untouched
  assert.equal(parsedMirror.gltf.materials[1].name, 'Solar_Glass')
  assert.equal(parsedMirror.gltf.materials[1].pbrMetallicRoughness.metallicFactor, undefined)

  const silver = patchGlbPaintCoat(glb, 'silver')
  const parsedSilver = parseGlbChunks(silver.bytes)
  assert.equal(parsedSilver.gltf.materials[0].pbrMetallicRoughness.metallicFactor, 0.85)
  assert.equal(parsedSilver.gltf.materials[0].pbrMetallicRoughness.roughnessFactor, 0.16)

  // Zero-match paint coat fails closed instead of silently becoming a no-op
  const noPaintGlb = buildSyntheticCarGlb({ paintOnlyGlass: true })
  assert.throws(() => patchGlbPaintCoat(noPaintGlb, 'mirror'), /0 exterior paint materials matched/)
})

test('runGate1 --dry-run and runFullVerify --skip-gpu record exact SHA-256 provenance', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sf-verify-test-'))
  try {
    const glb = buildSyntheticCarGlb()
    const glbPath = join(tmp, 'exterior.glb')
    const specPath = join(tmp, 'rig.json')
    const g1Out = join(tmp, 'g1')
    const fullOut = join(tmp, 'full')
    writeFileSync(glbPath, glb)
    writeFileSync(specPath, JSON.stringify(makeCleanSpec(), null, 2))

    const g1Report = await runGate1(parseSfVerifyArgs(['--gate1', glbPath, '--out', g1Out, '--paint', 'mirror', '--dry-run']))
    assert.equal(g1Report.ok, true)
    assert.equal(g1Report.dryRun, true)
    assert.equal(g1Report.input.sha256, sha256Buffer(glb))
    assert.equal(g1Report.plan.shots.length, 5)
    const diskG1 = JSON.parse(readFileSync(join(g1Out, 'gate1-report.json'), 'utf8'))
    assert.equal(diskG1.input.sha256, sha256Buffer(glb))

    const fullReport = await runFullVerify(parseSfVerifyArgs(['--full', glbPath, '--spec', specPath, '--out', fullOut, '--skip-gpu']))
    assert.equal(fullReport.ok, true)
    assert.equal(fullReport.gpuExecuted, false)
    assert.equal(fullReport.inputs.hi.sha256, sha256Buffer(glb))
    assert.equal(fullReport.inputs.spec.sha256, sha256Buffer(readFileSync(specPath)))
    assert.equal(fullReport.driverFit.ok, true)
    const diskFull = JSON.parse(readFileSync(join(fullOut, 'sf-verify-report.json'), 'utf8'))
    assert.equal(diskFull.driverFit.ok, true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// ── 3. Rig Spec Validation Controls ───────────────────────────────────────────

test('validateRigSpec enforces axes, separate seatHip vs animOrigin, doors, and wheel pivots', () => {
  const clean = makeCleanSpec()
  assert.equal(validateRigSpec(clean).ok, true)

  const badAxes = makeCleanSpec({ axes: { forward: '+X', up: '+Z', right: '-Y' } })
  const rAxes = validateRigSpec(badAxes)
  assert.equal(rAxes.ok, false)
  assert.ok(rAxes.errors.some((e) => e.includes('spec.axes')))

  const sameOrigin = makeCleanSpec()
  sameOrigin.driver.animOrigin = [...sameOrigin.driver.seatHip]
  const rSame = validateRigSpec(sameOrigin)
  assert.equal(rSame.ok, false)
  assert.ok(rSame.errors.some((e) => e.includes('seatHip') && e.includes('animOrigin')))

  const badDoor = makeCleanSpec()
  badDoor.doors.fl.pivot = [0.85, 0.55, 0.96] // wrong Z sign for left door!
  const rDoor = validateRigSpec(badDoor)
  assert.equal(rDoor.ok, false)
  assert.ok(rDoor.errors.some((e) => e.includes('doors.fl.pivot')))

  const badWheels = makeCleanSpec()
  badWheels.wheels.fl.pivot = [-2.0, 0.35, -0.82]
  badWheels.wheels.fr.pivot = [-2.0, 0.35, 0.82]
  const rWheels = validateRigSpec(badWheels)
  assert.equal(rWheels.ok, false)
  assert.ok(rWheels.errors.some((e) => e.includes('front axle X')))
})

// ── 4. Driver-vs-Exported-GLB-Triangle Fit Controls (Positive & Negative) ─────

test('POSITIVE CONTROL: clean seated pose passes with exact mm distances against GLB triangles', () => {
  const glb = buildSyntheticCarGlb()
  const spec = makeCleanSpec()
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, true, JSON.stringify(res.failures))
  assert.ok(res.matchedTriangles.steeringRim > 100)
  assert.equal(res.matchedTriangles.accelerator, 2)
  assert.equal(res.matchedTriangles.brake, 2)
  assert.equal(res.matchedTriangles.roof, 2)
  // Exact mm measurements:
  // Right shoe front at X = 0.59 + 0.215 = 0.805 m, accelerator pad at X = 0.815 m -> 10.0 mm clearance at rest!
  assert.ok(Math.abs(res.metricsMm.rightShoeToAcceleratorMinMm - 10.0) < 0.2, `expected ~10.0 mm accel gap, got ${res.metricsMm.rightShoeToAcceleratorMinMm}`)
  assert.equal(res.metricsMm.shoeMaxPenetrationMm, 0)
  // Hands placed on rim centerlines with 22mm box half-extent overlapping 16mm tube -> 0 mm gap!
  assert.ok(res.metricsMm.leftHandToRimMaxMm < 1.0)
  assert.ok(res.metricsMm.rightHandToRimMaxMm < 1.0)
  // Roof at Y=1.40 m, headTop at Y=1.24 m -> exactly 160.0 mm headroom!
  assert.ok(Math.abs(res.metricsMm.headToRoofVerticalMm - 160.0) < 0.2, `expected ~160.0 mm headroom, got ${res.metricsMm.headToRoofVerticalMm}`)
})

test('NEGATIVE CONTROL: shoe intersecting a rotated accelerator pedal triangle FAILS with exact penetration', () => {
  const glb = buildSyntheticCarGlb({ accelFaceX: 0.815 })
  const spec = makeCleanSpec()
  // Reverse the pedal rotation axis (-Z instead of +Z) so pressing the pedal swings the pad BACKWARD (-X)
  // straight into the driver's right shoe (which is cleanly 10 mm clear at rest stroke=0)!
  spec.pedals.accelerator.axis = [0, 0, -1]
  spec.pedals.accelerator.maxTravelRad = 0.25
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, false, 'rotated pedal intersecting shoe must FAIL')
  const restPose = res.poses.find((p) => p.kind === 'accelerator' && p.stroke === 0)
  const fullPose = res.poses.find((p) => p.kind === 'accelerator' && p.stroke === 1)
  assert.equal(restPose.rightHitPairs, 0, 'shoe is clear at rest stroke=0 (proves rotated triangle check!)')
  assert.ok(Math.abs(restPose.rightClearanceMm - 10.0) < 0.2)
  assert.ok(fullPose.rightHitPairs > 0, 'shoe collides when accelerator rotates into foot at stroke=1')
  assert.ok(fullPose.rightPenetrationMm > 5.0, `expected > 5 mm exact penetration, got ${fullPose.rightPenetrationMm}`)
  assert.ok(res.failures.some((f) => f.code === 'SHOE_PEDAL_PENETRATION' && f.pedal === 'accelerator' && f.stroke === 1))
})

test('NEGATIVE CONTROL: hands off steering rim beyond threshold FAILS with exact mm distance', () => {
  const glb = buildSyntheticCarGlb()
  const spec = makeCleanSpec()
  // Pull hands 75 mm backward (-X) away from the steering wheel rim.
  spec.driver.handOffsetMeters = [-0.075, 0, 0]
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, false)
  assert.ok(res.failures.some((f) => f.code === 'HAND_OFF_RIM' && f.side === 'left'))
  assert.ok(res.failures.some((f) => f.code === 'HAND_OFF_RIM' && f.side === 'right'))
  // Tilted rim (axis [-0.92, 0.39, 0]) shifted -75 mm along -X -> ~29 mm exact 3D air gap (> 15 mm threshold)
  assert.ok(res.metricsMm.leftHandToRimMaxMm > 25 && res.metricsMm.leftHandToRimMaxMm < 35, `got ${res.metricsMm.leftHandToRimMaxMm} mm`)
})

test('NEGATIVE CONTROL: head colliding with or too close to roof FAILS', () => {
  const glb = buildSyntheticCarGlb({ roofY: 1.255 }) // only 15 mm above headTop (1.24 m), threshold is 35 mm
  const spec = makeCleanSpec()
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, false)
  assert.ok(res.failures.some((f) => f.code === 'HEAD_ROOF_CLEARANCE'))
  assert.ok(Math.abs(res.metricsMm.headToRoofVerticalMm - 15.0) < 0.2)
})

test('NEGATIVE CONTROL (ZERO-MATCH GUARD): missing or mismatched part names FAIL hard', () => {
  const glb = buildSyntheticCarGlb()

  // 1. Mismatched steering rim material
  const badRim = makeCleanSpec()
  badRim.steering.rimMaterials = ['NonExistent.Leather']
  const rRim = runDriverFitCheck(glb, badRim)
  assert.equal(rRim.ok, false)
  assert.equal(rRim.matchedTriangles.steeringRim, 0)
  assert.ok(rRim.failures.some((f) => f.code === 'ZERO_TRIANGLES_MATCHED' && f.part === 'steeringRim'))

  // 2. Missing accelerator mesh in exported GLB
  const glbNoAccel = buildSyntheticCarGlb({ includeAccel: false })
  const rAccel = runDriverFitCheck(glbNoAccel, makeCleanSpec())
  assert.equal(rAccel.ok, false)
  assert.equal(rAccel.matchedTriangles.accelerator, 0)
  assert.ok(rAccel.failures.some((f) => f.code === 'ZERO_TRIANGLES_MATCHED' && f.part === 'accelerator'))

  // 3. Missing roof mesh in exported GLB
  const glbNoRoof = buildSyntheticCarGlb({ includeRoof: false })
  const rRoof = runDriverFitCheck(glbNoRoof, makeCleanSpec())
  assert.equal(rRoof.ok, false)
  assert.equal(rRoof.matchedTriangles.roof, 0)
  assert.ok(rRoof.failures.some((f) => f.code === 'ZERO_TRIANGLES_MATCHED' && f.part === 'roof'))
})

test('CLI subprocess exit codes: 0 on pass, 1 on driver-fit failure, 2 on usage error', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sf-verify-cli-'))
  try {
    const glbPath = join(tmp, 'car.glb')
    const okSpecPath = join(tmp, 'ok.json')
    const badSpecPath = join(tmp, 'bad.json')
    writeFileSync(glbPath, buildSyntheticCarGlb())
    writeFileSync(okSpecPath, JSON.stringify(makeCleanSpec()))
    const badSpec = makeCleanSpec()
    badSpec.roof.node = 'Missing_Roof_Node'
    writeFileSync(badSpecPath, JSON.stringify(badSpec))

    const helpRes = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' })
    assert.equal(helpRes.status, 0)
    assert.ok(helpRes.stdout.includes('--gate1') && helpRes.stdout.includes('--full'))

    const okRes = spawnSync(process.execPath, [CLI, '--check-driver', glbPath, '--spec', okSpecPath], { encoding: 'utf8' })
    assert.equal(okRes.status, 0, okRes.stderr)
    assert.equal(JSON.parse(okRes.stdout).ok, true)

    const failRes = spawnSync(process.execPath, [CLI, '--check-driver', glbPath, '--spec', badSpecPath], { encoding: 'utf8' })
    assert.equal(failRes.status, 1)
    assert.ok(failRes.stderr.includes('ZERO_TRIANGLES_MATCHED'))

    const usageRes = spawnSync(process.execPath, [CLI, '--unknown-flag'], { encoding: 'utf8' })
    assert.equal(usageRes.status, 2)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('readGlbTriangles resolves node translations and steeringGripPoints stays on rim circle', () => {
  const glb = buildSyntheticCarGlb()
  const parsed = readGlbTriangles(glb)
  assert.ok(parsed.nodesByName.has('Wheel_FL'))
  assert.deepEqual(parsed.nodesByName.get('Wheel_FL').worldOrigin, [1.45, 0.35, -0.82])
  const spec = validateRigSpec(makeCleanSpec()).normalized
  const grips = steeringGripPoints(spec.steering, 0.4)
  const dl = Math.hypot(grips.left[0] - spec.steering.pivot[0], grips.left[1] - spec.steering.pivot[1], grips.left[2] - spec.steering.pivot[2])
  const dr = Math.hypot(grips.right[0] - spec.steering.pivot[0], grips.right[1] - spec.steering.pivot[1], grips.right[2] - spec.steering.pivot[2])
  assert.ok(Math.abs(dl - spec.steering.radiusMeters) < 1e-6)
  assert.ok(Math.abs(dr - spec.steering.radiusMeters) < 1e-6)
  const rotPt = rotatePointAroundAxis([1, 0, 0], [0, 0, 0], [0, 0, 1], Math.PI / 2)
  assert.ok(Math.abs(rotPt[0]) < 1e-9 && Math.abs(rotPt[1] - 1) < 1e-9)
})
