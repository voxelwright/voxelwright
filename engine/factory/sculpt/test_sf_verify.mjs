// Offline unit and contract tests for engine/factory/sculpt/sf-verify.mjs (#2213).
// Run with: node --test engine/factory/sculpt/test_sf_verify.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildFullPlan,
  buildGate1Plan,
  buildHeavyForwardArgs,
  classifyPaintMaterials,
  makeTri,
  matchTriangles,
  measureHeadroomVertical,
  needsGpu,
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
 * steering leather rim, accelerator & brake pedal quads, and flat or sloped roof headliner.
 */
function buildSyntheticCarGlb({
  steeringPivot = [0.42, 0.80, -0.38],
  steeringAxis = [-0.92, 0.39, 0],
  steeringRadius = 0.17,
  accelFaceX = 0.853,
  accelYRange = [0.15, 0.34],
  accelZRange = [-0.26, -0.12],
  brakeFaceX = 0.885,
  brakeYRange = [0.16, 0.32],
  brakeZRange = [-0.42, -0.31],
  roofY = 1.42,
  roofRearY = null,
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

  addGeoNode('Body_Shell', buildQuad([[-2.35, 0.22, -1.01], [2.35, 0.22, -1.01], [2.35, 0.88, 1.01], [-2.35, 0.88, 1.01]], [0, 1, 0]), mPaint)
  addGeoNode('Glass_Windshield', buildQuad([[0.95, 0.90, -0.68], [0.95, 0.90, 0.68], [0.25, 1.38, 0.58], [0.25, 1.38, -0.58]], [0.6, 0.8, 0]), mGlass)

  addGeoNode('Door_FL', buildQuad([[0.85, 0.30, -0.96], [-0.45, 0.30, -0.96], [-0.45, 0.92, -0.96], [0.85, 0.92, -0.96]], [0, 0, -1]), mPaint)
  addGeoNode('Door_FR', buildQuad([[0.85, 0.30, 0.96], [-0.45, 0.30, 0.96], [-0.45, 0.92, 0.96], [0.85, 0.92, 0.96]], [0, 0, 1]), mPaint)

  for (const [tag, x, z] of [['FL', 1.45, -0.82], ['FR', 1.45, 0.82], ['RL', -1.40, -0.82], ['RR', -1.40, 0.82]]) {
    addGeoNode(`Wheel_${tag}`, buildQuad([[-0.35, -0.35, 0], [0.35, -0.35, 0], [0.35, 0.35, 0], [-0.35, 0.35, 0]], [0, 0, Math.sign(z)]), mTire, { translation: [x, 0.35, z] })
  }

  const rimGeo = buildSteeringRimRing(steeringPivot, steeringAxis, steeringRadius, 0.016, 24)
  addGeoNode('Cabin.Steering', rimGeo, mRim)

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

  if (includeRoof) {
    const rearY = roofRearY ?? roofY
    addGeoNode(
      'Interior.Headliner',
      buildQuad(
        [
          [-0.85, rearY, -0.65],
          [0.45, roofY, -0.65],
          [0.45, roofY, 0.65],
          [-0.85, rearY, 0.65],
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

/**
 * Clean seated spec driving the REAL repo skinned `.chr` character (`engine/sf/characters/style-c.chr`)
 * from `animOrigin = [0.12, 0.30, -0.38]`.
 * At this origin:
 *   - Real skinned right foot front reaches X = 0.843 m -> 10.0 mm clear of accelerator at X = 0.853 m.
 *   - Real skinned hands reach the 16 mm steering leather rim via real 2-bone arm IK.
 *   - Real skinned head crown sits at Y = 1.298 m -> 122 mm below roof at Y = 1.42 m.
 */
function makeCleanSpec(overrides = {}) {
  const base = {
    id: 'test_coupe',
    axes: { forward: '+X', up: '+Y', right: '+Z' },
    driver: {
      seatHip: [0.0, 0.51, -0.38],
      animOrigin: [0.12, 0.30, -0.38],
      eye: [-0.04, 1.15, -0.38],
      cabinHeightMeters: 1.12,
      cabinHalfWidthMeters: 0.35,
      // Right foot follows accelerator travel along +X across stroke 0 -> 1.0 (keeping ~10 mm contact gap at every stroke).
      throttleAnkleShiftMeters: [0.055, -0.005, 0],
    },
    steering: {
      node: 'Cabin.Steering',
      rimMaterials: ['Interior.SteeringHide'],
      pivot: [0.42, 0.80, -0.38],
      axis: [-0.92, 0.39, 0],
      radiusMeters: 0.17,
      gripOffsetMeters: 0,
      gripAngleRad: 0.25,
      checkTurnAngles: [0, 0.4, -0.4],
    },
    pedals: {
      accelerator: {
        node: 'Cabin.Pedal.Accelerator',
        materials: ['Interior.PedalPad'],
        pivot: [0.853, 0.48, -0.20],
        axis: [0, 0, 1],
        maxTravelRad: 0.24,
      },
      brake: {
        node: 'Cabin.Pedal.Brake',
        materials: ['Interior.PedalPad'],
        pivot: [0.885, 0.48, -0.36],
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

// ── 1. CLI Argument Validation, Queue Coupling & Path Resolution ──────────────

test('parseSfVerifyArgs validates modes, rejects GPU queue bypass flags on --gate1, and defaults --full to day+night', () => {
  assert.equal(parseSfVerifyArgs(['--help']).help, true)

  const g1 = parseSfVerifyArgs(['--gate1', 'ext.glb', '--out', '/tmp/out'])
  assert.equal(g1.mode, 'gate1')
  assert.equal(g1.paint, 'mirror')
  assert.equal(needsGpu(g1), true)

  const g1Dry = parseSfVerifyArgs(['--gate1=ext.glb', '--paint=silver', '--dry-run'])
  assert.equal(g1Dry.paint, 'silver')
  assert.equal(needsGpu(g1Dry), false)

  // Review finding #5: --skip-gpu / --check-driver MUST be rejected with --gate1 so GPU never bypasses heavy.mjs!
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'car.glb', '--out', 'out', '--skip-gpu']), /--skip-gpu cannot be combined with --gate1/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'car.glb', '--out', 'out', '--check-driver']), /--check-driver cannot be combined with --gate1/)

  // Review finding #7: --full includes night captures by default, --day-only opts out, --night kept as alias.
  const fullDefault = parseSfVerifyArgs(['--full', 'pkg/', '--spec', 'rig.json', '--out', '/tmp/full'])
  assert.equal(fullDefault.mode, 'full')
  assert.equal(fullDefault.night, true)
  assert.equal(needsGpu(fullDefault), true)

  const fullDayOnly = parseSfVerifyArgs(['--full', 'pkg/', '--spec', 'rig.json', '--out', '/tmp/full', '--day-only'])
  assert.equal(fullDayOnly.night, false)

  const fullNightAlias = parseSfVerifyArgs(['--full', 'pkg/', '--spec', 'rig.json', '--out', '/tmp/full', '--night', '--skip-gpu'])
  assert.equal(fullNightAlias.night, true)
  assert.equal(fullNightAlias.skipGpu, true)
  assert.equal(needsGpu(fullNightAlias), false)

  assert.throws(() => parseSfVerifyArgs(['--full', 'pkg/', '--spec', 'rig.json', '--out', 'o', '--night', '--day-only']), /Cannot combine --night and --day-only/)

  const drv = parseSfVerifyArgs(['--check-driver', 'car.glb', '--spec', 'rig.json'])
  assert.equal(drv.mode, 'check-driver')
  assert.equal(needsGpu(drv), false)

  assert.throws(() => parseSfVerifyArgs([]), /Specify a mode/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb', '--full', 'b.glb', '--spec', 'r.json', '--out', 'o']), /not both/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb']), /requires --out/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb', '--out', 'o', '--paint', 'neon']), /Invalid --paint/)
  assert.throws(() => parseSfVerifyArgs(['--full', 'a.glb', '--out', 'o']), /requires --spec/)
  assert.throws(() => parseSfVerifyArgs(['--gate1', 'a.glb', '--out', 'o', '--viewport', '100,100']), /Invalid --viewport/)
  assert.throws(() => parseSfVerifyArgs(['--bogus']), /Unknown option/)
})

test('shouldRouteThroughHeavyQueue stays coupled to needsGpu and buildHeavyForwardArgs resolves relative paths', () => {
  const g1 = parseSfVerifyArgs(['--gate1', 'ext.glb', '--out', '/tmp/out'])
  assert.equal(shouldRouteThroughHeavyQueue(g1, {}), true)
  assert.equal(shouldRouteThroughHeavyQueue({ ...g1, noQueue: true }, {}), false)
  assert.equal(shouldRouteThroughHeavyQueue({ ...g1, dryRun: true }, {}), false)
  assert.equal(shouldRouteThroughHeavyQueue(g1, { ENGINE_TURN: '1' }), false)
  assert.equal(shouldRouteThroughHeavyQueue(g1, { VW_IN_HEAVY_QUEUE: '1' }), false)

  const fullSkip = parseSfVerifyArgs(['--full', 'pkg', '--spec', 'r.json', '--out', '/tmp/o', '--skip-gpu'])
  assert.equal(shouldRouteThroughHeavyQueue(fullSkip, {}), false)

  // Review finding #6: relative paths resolved against caller cwd before forwarding to heavy.mjs!
  const fakeCwd = '/tmp/caller/subdir'
  const fwdGate1 = buildHeavyForwardArgs(['--gate1', './ext.glb', '--out=../out-g1', '--paint', 'mirror'], 'gate1', fakeCwd)
  const g1Idx = fwdGate1.indexOf('--gate1')
  assert.equal(fwdGate1[g1Idx + 1], resolve(fakeCwd, './ext.glb'))
  assert.ok(isAbsolute(fwdGate1[g1Idx + 1]))
  const outEq = fwdGate1.find((a) => a.startsWith('--out='))
  assert.equal(outEq, `--out=${resolve(fakeCwd, '../out-g1')}`)
  assert.ok(fwdGate1.includes('--no-queue'))

  const fwdFull = buildHeavyForwardArgs(['--full=pkg', '--spec', 'specs/rig.json', '--out', 'verify-out'], 'full', fakeCwd)
  assert.ok(fwdFull.includes(`--full=${resolve(fakeCwd, 'pkg')}`))
  assert.equal(fwdFull[fwdFull.indexOf('--spec') + 1], resolve(fakeCwd, 'specs/rig.json'))
  assert.equal(fwdFull[fwdFull.indexOf('--out') + 1], resolve(fakeCwd, 'verify-out'))
})

// ── 2. Plan Generation, Paint Check-Coat Patching & SHA-256 Provenance ────────

test('buildGate1Plan and buildFullPlan generate required SF daylight, night, and studio frames', () => {
  const bounds = { min: [-2.35, 0, -1.01], max: [2.35, 1.44, 1.01], size: [4.7, 1.44, 2.02] }
  const g1 = buildGate1Plan(bounds, { paint: 'mirror' })
  assert.deepEqual(
    g1.shots.map((s) => s.file),
    ['gate1-front34.png', 'gate1-side-flank.png', 'gate1-rear34.png', 'gate1-rear-shoulder.png', 'gate1-swatch.png'],
  )
  assert.equal(g1.shots.filter((s) => s.env === 'city').length, 4)
  assert.equal(g1.shots.filter((s) => s.env === 'podium').length, 1)

  const spec = validateRigSpec(makeCleanSpec()).normalized
  // Default full plan includes both daylight and night captures (9 shots).
  const fDefault = buildFullPlan(bounds, spec)
  assert.equal(fDefault.shots.length, 9)
  assert.ok(fDefault.shots.some((s) => s.file === 'night-front.png' && s.hour === 22.5 && s.lamps.head > 0))
  assert.ok(fDefault.shots.some((s) => s.file === 'night-rear.png' && s.lamps.brake > 0))
  assert.ok(fDefault.shots.some((s) => s.file === 'night-cabin.png'))

  // Day-only plan has the 6 daylight shots.
  const fDay = buildFullPlan(bounds, spec, { night: false })
  assert.deepEqual(
    fDay.shots.map((s) => s.file),
    ['tier-L0.png', 'detail-side.png', 'detail-rear.png', 'cabin-driving.png', 'driver-door-full.png', 'detail-window.png'],
  )
  assert.ok(fDay.shots.find((s) => s.name === 'driver-door-full').doors[0] > 0.5)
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
  assert.equal(parsedMirror.gltf.materials[1].name, 'Solar_Glass')
  assert.equal(parsedMirror.gltf.materials[1].pbrMetallicRoughness.metallicFactor, undefined)

  const silver = patchGlbPaintCoat(glb, 'silver')
  const parsedSilver = parseGlbChunks(silver.bytes)
  assert.equal(parsedSilver.gltf.materials[0].pbrMetallicRoughness.metallicFactor, 0.85)
  assert.equal(parsedSilver.gltf.materials[0].pbrMetallicRoughness.roughnessFactor, 0.16)

  const noPaintGlb = buildSyntheticCarGlb({ paintOnlyGlass: true })
  assert.throws(() => patchGlbPaintCoat(noPaintGlb, 'mirror'), /0 exterior paint materials matched/)

  const badgeAndTrimGltf = {
    materials: [
      { name: 'Lunar silver • metallic clearcoat', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.82, 1] } },
      { name: 'Jäger • fired enamel', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
      { name: 'Black piano lacquer', pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1] } },
      { name: 'Custom Textured Paint', extras: { vwRole: 'paint' }, pbrMetallicRoughness: { baseColorTexture: { index: 1 } } },
    ],
  }
  // Explicit vwRole: 'paint' overrides textured heuristic; without explicit role, textured badges and piano trim are skipped.
  assert.deepEqual(classifyPaintMaterials(badgeAndTrimGltf), [3])
  assert.deepEqual(classifyPaintMaterials({ materials: badgeAndTrimGltf.materials.slice(0, 3) }), [0])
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
    assert.equal(fullReport.ok, true, JSON.stringify(fullReport.findings))
    assert.equal(fullReport.gpuExecuted, false)
    assert.equal(fullReport.plan.shots.length, 9, 'default --full plan includes day + night')
    assert.equal(fullReport.inputs.hi.sha256, sha256Buffer(glb))
    assert.equal(fullReport.inputs.spec.sha256, sha256Buffer(readFileSync(specPath)))
    assert.equal(fullReport.driverFit.ok, true)
    assert.equal(fullReport.driverFit.source, 'skinned-chr')
    const diskFull = JSON.parse(readFileSync(join(fullOut, 'sf-verify-report.json'), 'utf8'))
    assert.equal(diskFull.driverFit.ok, true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// ── 3. Rig Spec & Empty Selector Controls ─────────────────────────────────────

test('validateRigSpec enforces axes, separate seatHip vs animOrigin, doors, wheels, and rejects empty selectors', () => {
  const clean = makeCleanSpec()
  assert.equal(validateRigSpec(clean).ok, true)

  const badAxes = makeCleanSpec({ axes: { forward: '+X', up: '+Z', right: '-Y' } })
  assert.ok(validateRigSpec(badAxes).errors.some((e) => e.includes('spec.axes')))

  const sameOrigin = makeCleanSpec()
  sameOrigin.driver.animOrigin = [...sameOrigin.driver.seatHip]
  assert.ok(validateRigSpec(sameOrigin).errors.some((e) => e.includes('seatHip') && e.includes('animOrigin')))

  const badDoor = makeCleanSpec()
  badDoor.doors.fl.pivot = [0.85, 0.55, 0.96]
  assert.ok(validateRigSpec(badDoor).errors.some((e) => e.includes('doors.fl.pivot')))

  const badWheels = makeCleanSpec()
  badWheels.wheels.fl.pivot = [-2.0, 0.35, -0.82]
  badWheels.wheels.fr.pivot = [-2.0, 0.35, 0.82]
  assert.ok(validateRigSpec(badWheels).errors.some((e) => e.includes('front axle X')))

  // Review finding #4: empty selector `{}` on footrest MUST fail hard (never match all triangles!).
  const emptyFootrest = makeCleanSpec()
  emptyFootrest.pedals.footrest = {}
  const rEmpty = validateRigSpec(emptyFootrest)
  assert.equal(rEmpty.ok, false)
  assert.ok(rEmpty.errors.some((e) => e.includes('footrest')))

  const glb = buildSyntheticCarGlb()
  const rFitEmpty = runDriverFitCheck(glb, emptyFootrest)
  assert.equal(rFitEmpty.ok, false)
  assert.ok(rFitEmpty.failures.some((f) => f.code === 'SPEC_INVALID' && f.message.includes('footrest')))

  assert.throws(() => matchTriangles([], { nodes: [], materials: [], nodePattern: null, materialPattern: null }), /empty triangle selector/i)
})

// ── 4. Real Skinned Driver vs Exported GLB Triangle Controls ──────────────────

test('POSITIVE CONTROL: real skinned .chr driver passes with exact mm distances against GLB triangles', () => {
  const glb = buildSyntheticCarGlb()
  const spec = makeCleanSpec()
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, true, JSON.stringify(res.failures))
  assert.equal(res.source, 'skinned-chr')
  assert.ok(res.matchedTriangles.steeringRim > 100)
  assert.equal(res.matchedTriangles.accelerator, 2)
  assert.equal(res.matchedTriangles.brake, 2)
  assert.equal(res.matchedTriangles.roof, 2)
  // Exact mm measurements from real skinned style-c.chr:
  // Right foot stays within ~10-16 mm of accelerator across ALL strokes (0, 0.5, 1.0) with 0 penetrations!
  assert.ok(Math.abs(res.metricsMm.rightShoeToAcceleratorMinMm - 10.0) < 2.0, `expected ~10 mm accel min gap, got ${res.metricsMm.rightShoeToAcceleratorMinMm}`)
  assert.ok(res.metricsMm.rightShoeToAcceleratorMaxMm <= 25.0, `expected <= 25 mm accel gap across ALL strokes, got ${res.metricsMm.rightShoeToAcceleratorMaxMm}`)
  assert.equal(res.metricsMm.shoeMaxPenetrationMm, 0)
  assert.ok(res.metricsMm.leftHandToRimMaxMm < 15.0)
  assert.ok(res.metricsMm.rightHandToRimMaxMm < 15.0)
  // Real skinned head crown at Y = 1.298 m vs roof at Y = 1.420 m -> ~122 mm headroom!
  assert.ok(Math.abs(res.metricsMm.headToRoofVerticalMm - 122.0) < 3.0, `expected ~122 mm headroom, got ${res.metricsMm.headToRoofVerticalMm}`)
})

test('REGRESSION (Blocker #1): moving animOrigin to [10, 10, 10] FAILS hand, pedal, AND roof checks', () => {
  const glb = buildSyntheticCarGlb()

  // 1a. Real skinned .chr path (even if explicit ankles & headTop are still inside the cabin!)
  const farChrSpec = makeCleanSpec()
  farChrSpec.driver.animOrigin = [10, 10, 10]
  farChrSpec.driver.ankles = { left: [0.50, 0.25, -0.50], right: [0.65, 0.25, -0.20] }
  farChrSpec.driver.headTop = [0.05, 1.29, -0.36]
  const resChr = runDriverFitCheck(glb, farChrSpec)
  assert.equal(resChr.ok, false)
  assert.ok(resChr.failures.some((f) => f.code === 'HAND_OFF_RIM'), 'hands from animOrigin=[10,10,10] must fail HAND_OFF_RIM')
  assert.ok(resChr.metricsMm.leftHandToRimMaxMm > 10_000, `expected >10,000 mm hand gap, got ${resChr.metricsMm.leftHandToRimMaxMm}`)
  assert.ok(resChr.failures.some((f) => f.code === 'SHOE_PEDAL_UNREACHABLE'), 'feet from animOrigin=[10,10,10] must fail SHOE_PEDAL_UNREACHABLE')
  assert.ok(resChr.failures.some((f) => f.code === 'HEAD_ROOF_OUTSIDE_FOOTPRINT'), 'skinned head from animOrigin=[10,10,10] must fail HEAD_ROOF_OUTSIDE_FOOTPRINT')

  // 1b. Synthetic rig mode (offsets strictly relative to animOrigin)
  const rigSpec = makeCleanSpec()
  rigSpec.driver.rig = {
    leftHandOffset: [0.30, 0.54, -0.165],
    rightHandOffset: [0.30, 0.54, 0.165],
    leftAnkleOffset: [0.38, -0.05, -0.14],
    rightAnkleOffset: [0.508, -0.05, 0.18],
    headTopOffset: [-0.10, 0.99, 0],
  }
  const resRigOk = runDriverFitCheck(glb, rigSpec)
  assert.equal(resRigOk.source, 'synthetic-rig')
  assert.equal(resRigOk.ok, true, JSON.stringify(resRigOk.failures))

  rigSpec.driver.animOrigin = [10, 10, 10]
  const resRigFar = runDriverFitCheck(glb, rigSpec)
  assert.equal(resRigFar.ok, false)
  assert.ok(resRigFar.failures.some((f) => f.code === 'HAND_OFF_RIM'))
  assert.ok(resRigFar.failures.some((f) => f.code === 'SHOE_PEDAL_UNREACHABLE'))
  assert.ok(resRigFar.failures.some((f) => f.code === 'HEAD_ROOF_OUTSIDE_FOOTPRINT'))
})

test('REGRESSION (High #2): accelerator reach is enforced at EVERY sampled stroke (rest pass + full-travel fail, and strokes=[0.5,1] far ankle)', () => {
  const glb = buildSyntheticCarGlb()

  // 2a. Far ankle with strokes=[0.5, 1] fails reach check.
  const farSpec = makeCleanSpec()
  farSpec.pedals.accelerator.strokes = [0.5, 1]
  farSpec.driver.ankles = { left: [0.50, 0.25, -0.50], right: [-1.0, 0.25, -0.20] }
  const resFar = runDriverFitCheck(glb, farSpec)
  assert.equal(resFar.ok, false, 'far right ankle with strokes=[0.5, 1] must FAIL reach check')
  assert.ok(resFar.failures.some((f) => f.code === 'SHOE_PEDAL_UNREACHABLE' && f.pedal === 'accelerator'))
  assert.ok(resFar.metricsMm.rightShoeToAcceleratorMinMm > 500, `expected >500 mm unreachable gap, got ${resFar.metricsMm.rightShoeToAcceleratorMinMm}`)

  // 2b. Rest stroke (0) passes reach (~10 mm <= 25 mm), while full travel (1.0) leaves shoe > 25 mm behind -> MUST FAIL at stroke=1!
  const shortReachSpec = makeCleanSpec()
  shortReachSpec.driver.throttleAnkleShiftMeters = [0, 0, 0]
  shortReachSpec.pedals.accelerator.maxTravelRad = 0.32
  const resShort = runDriverFitCheck(glb, shortReachSpec)
  assert.equal(resShort.ok, false, 'driver who reaches rest stroke 0 but cannot reach full travel stroke 1 must FAIL')
  const restPose = resShort.poses.find((p) => p.kind === 'accelerator' && p.stroke === 0)
  const fullPose = resShort.poses.find((p) => p.kind === 'accelerator' && p.stroke === 1)
  assert.ok(restPose.rightClearanceMm <= 25.0, `rest stroke 0 should pass reach (got ${restPose.rightClearanceMm} mm)`)
  assert.ok(fullPose.rightClearanceMm > 25.0, `full stroke 1 should exceed reach limit (got ${fullPose.rightClearanceMm} mm)`)
  assert.equal(resShort.failures.some((f) => f.code === 'SHOE_PEDAL_UNREACHABLE' && f.stroke === 0), false)
  assert.ok(resShort.failures.some((f) => f.code === 'SHOE_PEDAL_UNREACHABLE' && f.pedal === 'accelerator' && f.stroke === 1))
})

test('REGRESSION (High #3): exact vertical ray-cast headroom (outside footprint, sloped roof, and penetration)', () => {
  // 3a. Head outside roof horizontal footprint (`headTop = [4, 3, 0]`) MUST fail hard (no unsigned 3D fallback!)
  const glbFlat = buildSyntheticCarGlb({ roofY: 1.42 })
  const outsideSpec = makeCleanSpec()
  outsideSpec.driver.headTop = [4, 3, 0]
  const resOut = runDriverFitCheck(glbFlat, outsideSpec)
  assert.equal(resOut.ok, false)
  assert.ok(resOut.failures.some((f) => f.code === 'HEAD_ROOF_OUTSIDE_FOOTPRINT'))

  // 3b. Sloped roof: front X=0.45 at Y=1.45, rear X=-0.85 at Y=1.20 (rear vertex is 90 mm BELOW headTop Y=1.29!).
  // At skinned head X ~ 0.08, exact barycentric roof plane Y is ~1.379 m -> ~89 mm vertical clearance (>= 35 mm -> PASS!).
  const glbSloped = buildSyntheticCarGlb({ roofY: 1.45, roofRearY: 1.20 })
  const slopedSpec = makeCleanSpec()
  const resSloped = runDriverFitCheck(glbSloped, slopedSpec)
  assert.equal(resSloped.ok, true, `sloped roof should pass with exact barycentric clearance: ${JSON.stringify(resSloped.failures)}`)
  assert.ok(resSloped.metricsMm.headToRoofVerticalMm > 75 && resSloped.metricsMm.headToRoofVerticalMm < 105,
    `expected ~89 mm sloped clearance, got ${resSloped.metricsMm.headToRoofVerticalMm}`)

  // Direct unit check of exact barycentric vertical ray intersection on a sloped triangle:
  const slopedTri = makeTri([[0, 1.0, 0], [1, 2.0, 0], [0, 1.0, 1]])
  const hit = measureHeadroomVertical([0.4, 1.2, 0.2], [slopedTri])
  assert.equal(hit.covered, true)
  assert.equal(hit.penetrated, false)
  assert.ok(Math.abs(hit.roofYM - 1.4) < 1e-6)
  assert.ok(Math.abs(hit.clearanceMm - 200.0) < 1e-4)

  // 3c. Head poking through/above roof (`headTop.y = 1.48 > roofY = 1.42`) MUST fail with HEAD_ROOF_PENETRATION!
  const pokeSpec = makeCleanSpec()
  pokeSpec.driver.headTop = [0.05, 1.48, -0.36]
  const resPoke = runDriverFitCheck(glbFlat, pokeSpec)
  assert.equal(resPoke.ok, false)
  assert.ok(resPoke.failures.some((f) => f.code === 'HEAD_ROOF_PENETRATION'))
})

test('NEGATIVE CONTROL: shoe intersecting a rotated accelerator pedal triangle FAILS with exact penetration', () => {
  const glb = buildSyntheticCarGlb({ accelFaceX: 0.853 })
  const spec = makeCleanSpec()
  // Reverse the pedal rotation axis (-Z instead of +Z) so pressing the pedal swings the pad BACKWARD (-X)
  // straight into the real skinned right shoe (which is cleanly ~10 mm clear at rest stroke=0)!
  spec.pedals.accelerator.axis = [0, 0, -1]
  spec.pedals.accelerator.maxTravelRad = 0.25
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, false, 'rotated pedal intersecting shoe must FAIL')
  const restPose = res.poses.find((p) => p.kind === 'accelerator' && p.stroke === 0)
  const fullPose = res.poses.find((p) => p.kind === 'accelerator' && p.stroke === 1)
  assert.equal(restPose.rightHitPairs, 0, 'real skinned shoe is clear at rest stroke=0')
  assert.ok(restPose.rightClearanceMm > 8.0 && restPose.rightClearanceMm < 12.0)
  assert.ok(fullPose.rightHitPairs > 0, 'real skinned shoe collides when accelerator rotates into foot at stroke=1')
  assert.ok(fullPose.rightPenetrationMm > 5.0, `expected > 5 mm exact penetration, got ${fullPose.rightPenetrationMm}`)
  assert.ok(res.failures.some((f) => f.code === 'SHOE_PEDAL_PENETRATION' && f.pedal === 'accelerator' && f.stroke === 1))
})

test('NEGATIVE CONTROL: hands off steering rim beyond threshold FAILS with exact mm distance', () => {
  // Move the steering wheel 250 mm too far forward so real skinned arms cannot reach the rim!
  const farPivot = [0.67, 0.80, -0.38]
  const glb = buildSyntheticCarGlb({ steeringPivot: farPivot })
  const spec = makeCleanSpec()
  spec.steering.pivot = farPivot
  const res = runDriverFitCheck(glb, spec)
  assert.equal(res.ok, false)
  assert.ok(res.failures.some((f) => f.code === 'HAND_OFF_RIM' && f.side === 'left'))
  assert.ok(res.failures.some((f) => f.code === 'HAND_OFF_RIM' && f.side === 'right'))
  assert.ok(res.metricsMm.leftHandToRimMaxMm > 30, `got ${res.metricsMm.leftHandToRimMaxMm} mm`)
  assert.ok(res.metricsMm.rightHandToRimMaxMm > 30, `got ${res.metricsMm.rightHandToRimMaxMm} mm`)
})

test('NEGATIVE CONTROL (ZERO-MATCH GUARD): missing or mismatched part names FAIL hard', () => {
  const glb = buildSyntheticCarGlb()

  const badRim = makeCleanSpec()
  badRim.steering.rimMaterials = ['NonExistent.Leather']
  const rRim = runDriverFitCheck(glb, badRim)
  assert.equal(rRim.ok, false)
  assert.equal(rRim.matchedTriangles.steeringRim, 0)
  assert.ok(rRim.failures.some((f) => f.code === 'ZERO_TRIANGLES_MATCHED' && f.part === 'steeringRim'))

  const glbNoAccel = buildSyntheticCarGlb({ includeAccel: false })
  const rAccel = runDriverFitCheck(glbNoAccel, makeCleanSpec())
  assert.equal(rAccel.ok, false)
  assert.equal(rAccel.matchedTriangles.accelerator, 0)
  assert.ok(rAccel.failures.some((f) => f.code === 'ZERO_TRIANGLES_MATCHED' && f.part === 'accelerator'))

  const glbNoRoof = buildSyntheticCarGlb({ includeRoof: false })
  const rRoof = runDriverFitCheck(glbNoRoof, makeCleanSpec())
  assert.equal(rRoof.ok, false)
  assert.equal(rRoof.matchedTriangles.roof, 0)
  assert.ok(rRoof.failures.some((f) => f.code === 'ZERO_TRIANGLES_MATCHED' && f.part === 'roof'))
})

test('CLI subprocess exit codes: 0 on pass, 1 on driver-fit failure, 2 on usage/bypass error', () => {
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
    assert.ok(helpRes.stdout.includes('--gate1') && helpRes.stdout.includes('--day-only'))

    const okRes = spawnSync(process.execPath, [CLI, '--check-driver', glbPath, '--spec', okSpecPath], { encoding: 'utf8' })
    assert.equal(okRes.status, 0, okRes.stderr)
    assert.equal(JSON.parse(okRes.stdout).ok, true)

    const failRes = spawnSync(process.execPath, [CLI, '--check-driver', glbPath, '--spec', badSpecPath], { encoding: 'utf8' })
    assert.equal(failRes.status, 1)
    assert.ok(failRes.stderr.includes('ZERO_TRIANGLES_MATCHED'))

    const bypassRes = spawnSync(process.execPath, [CLI, '--gate1', glbPath, '--out', join(tmp, 'o'), '--skip-gpu'], { encoding: 'utf8' })
    assert.equal(bypassRes.status, 2)

    const bypassDrvRes = spawnSync(process.execPath, [CLI, '--gate1', glbPath, '--out', join(tmp, 'o'), '--check-driver'], { encoding: 'utf8' })
    assert.equal(bypassDrvRes.status, 2)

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
