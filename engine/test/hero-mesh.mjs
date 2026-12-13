import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { assertPageDrawsLooks, bakeGlbToCar, readGlb, writeBakedCar } from '../sf/bake-mesh.mjs'
import { controlsOf, exposedFaces, FINE_FACES, FINE_PART_CELLS, lookOver, lookWithin } from '../page/living.ts'
import { HERO_ALL_PARTS, HERO_FLAG_DOUBLE_SIDED, HERO_PART_ID, MAX_HERO_LOD1_TRIANGLES, MAX_HERO_PART_ID } from '../page/hero-limits.mjs'
import { createHeroFaceCoverer, heroFaceCovered, heroPaintFinish, vehicleHero, mechanicalOwnership } from '../page/hero-vehicle.ts'
import { coatOf } from '../page/paint.ts'
import { createStreetAndKept } from '../page/main/street-kept.ts'
import { palette } from '../page/march.ts'
import { createVehicleWorkbenchAdapter, emitWorkbenchLamps } from '../page/workbench-vehicle.ts'
import { HERO_SUBROLES, MAX_HMS_BYTES, MAX_HMS_TRIANGLES, inspectHeroTopology, packHeroMesh, reduceHeroExterior, validateHeroMesh } from '../sf/hero-mesh.mjs'
import { lensComponents } from '../sf/hero-atlas.mjs'
import { heroMaterialLayer, heroViewEvidence, segmentHeroMesh, HERO_LAYER, HERO_UNKNOWN } from '../sf/hero-segment.mjs'
import { MASK_CLASSES, MASK_ID, MASK_VIEWS } from '../sf/asset-masks.mjs'
import { decodeReviewedHeroMask, resolveHeroCutSpec, reviewedHeroRecipe } from '../sf/hero-bake.mjs'
import { deriveGenericVehicleCuts, detectVehicleLandmarks } from '../sf/hero-landmarks.mjs'
import { buildRichterK3Cuts, RICHTER_K3_CUTS } from '../sf/cars/richter-k3-cuts.mjs'
import { buildPatrolCuts } from '../sf/cars/patrol-cuts.mjs'
import { buildPiousCuts, PIOUS_SHUT_LINES } from '../sf/cars/pious-cuts.mjs'
import { buildSteinerCuts, STEINER_SHUT_LINES } from '../sf/cars/steiner-cuts.mjs'
import { simplify, toCells, traceGap } from '../sf/hero-shut-lines.mjs'
import { homedir } from 'node:os'
import { deriveHeroSeals, heroSealClearance } from '../sf/hero-cabin.mjs'
import { buildHeroEquipment, STROBE_SUBROLE } from '../sf/hero-equipment.mjs'
import { buildHeroExhaustTips } from '../sf/hero-engine-bay.mjs'
import { defineHeroVehicles, HERO_VEHICLES, heroBakeOptions, REQUIRED } from '../sf/hero-vehicles.mjs'
import { heroKeptLines, mergePrimaryWithExistingCabin } from '../sf/cars.mjs'
import { CABINS } from '../sf/cabin.mjs'
import { WHEEL_PRESETS } from '../sf/bake-mesh.mjs'
import { wheelLook } from '../page/wheel-spec.ts'
import { HANDLING } from '../sf/fleet.mjs'
import { CUT_SPECS } from '../sf/hero-bake.mjs'
import { WORKBENCH_SUITE_ASSETS } from '../sf/workbench-suites.mjs'
import { packLivery, parseHeroLivery } from '../page/hero-livery.ts'
import { deformHolds, heroDeformError, heroSilhouette } from '../sf/hero-check.mjs'
import { DEFAULT_HERO_GLB } from '../sf/workbench-suites.mjs'
import { unrun } from '../page/runs.ts'
import { readPng, writePng } from '../sf/detail.mjs'
import { fairLensNormals, fairPaintNormals, fairRearLenses, roleOf } from '../sf/hero-atlas.mjs'
import { GLASS_BLEND, HERO_INSTANCE_BYTES, HERO_SHADER, HERO_SHADOW_WGSL, PHONE_SURFACE_MASK_SIDE, createHeroRenderer, decodeSurfaceMask, heroBaselineOccupancy, heroBaselineTextureCount, heroLampSources, heroWindscreenFrit, patrolPulseMask, heroCrashRig, crashRigLocal, crashRigLocalOf, crashRigInput, crashGridStale, heroCrashRigsFound, setHeroSurfaceMaskTier, CRASH_FIELD_GAP } from '../page/hero-mesh.ts'
import { CRASH_IMPACT_FLOATS, CRASH_RIG_IN_FLOATS, CRASH_RIG_OUT_FLOATS, ENGINE_FIRE, VehicleDeformation } from '../page/crash-field.ts'
import { createPoliceHornSirenState, living, POLICE_HONK_HOLD_S, shouldEmitPatrolFlashers, stepPoliceHornSiren } from '../page/living.ts'
import { bentMeshStale, pieces as createPieces } from '../page/pieces.ts'
import { outsideAir, outsideAirJs } from '../page/car-sculpt.ts'
import { wasmOutsideAir } from '../page/fine-core.ts'
import { stripWindowGlass } from '../page/skin-clip.ts'
import { inBay, standing as garageStanding } from '../page/garages.ts'
import { createCarSummon } from '../page/summon.ts'

const tetra = [
  [0, 0, 0], [2, 0, 0], [0, 2, 0], [0, 0, 2],
]
const faces = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]]
const corners = faces.flatMap((face) => face.flatMap((id) => tetra[id]))

// One impact at [40, 20, 0] pushing along +z into an 80x40x40 box; crash_field.rs crushes the middle along +z.
const deformDent = () => {
  const t = new VehicleDeformation()
  return t.recordImpact(1, { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: [80, 40, 40] }, front: 0 }, [40, 20, 0], [0, 0, -1], 120, 12000, { min: [35, 18, 28], max: [45, 22, 36] })
}
const deformMesh = (positions, indices) => ({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices), labels: new Uint8Array(indices.length / 3) })
// A large flat source face whose centroid is the impact's centre [40, 20, 0] and whose corners are outside its core.
const bigFace = deformMesh([10, 10, 0, 70, 10, 0, 40, 40, 0], [0, 1, 2])

test('the deform gate reads the crash field at a large flat source face, not the face\'s own blend', () => {
  // #584: the Marconi Polygon's flat panels are large source faces whose corners sit outside an impact, so their blend
  // of warped corners stays flat while the field pushes their middle in. A reduced mesh that follows the field passes.
  const state = deformDent()
  // A dense grid, shifted by a fraction of a step so no sample lands on one of its vertices: the reduced mesh is read
  // by interpolation, as a baked car's is.
  const n = 48, step = 0.75, positions = [], indices = []
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push(22.29 + i * step, 2.37 + j * step, 0)
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i
    indices.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1)
  }
  const error = heroDeformError(bigFace, deformMesh(positions, indices), state)
  assert.ok(error.deformedSurface < 0.5, `a dense grid on the field passes: ${JSON.stringify(error)}`)
  const flat = heroDeformError(bigFace, bigFace, state)
  assert.ok(flat.deformedSurface > 1, `the undented face itself fails: ${JSON.stringify(flat)}`)
  assert.equal(error.status, 'measured')
  assert.ok(error.sourceLinear > 1, `the source face's own blend misses the crash field: ${JSON.stringify(error)}`)
})

test('the deform gate sees a reduced face that carries the crush past its support', () => {
  // The cold review of #584: fan the big face around a vertex at the impact's centre. The field is right at that vertex
  // (a check of centroids alone reads near 0), while halfway to the corner where the field fades, the fan drags the surface.
  const fan = deformMesh([10, 10, 0, 70, 10, 0, 40, 40, 0, 40, 20, 0], [3, 0, 1, 3, 1, 2, 3, 2, 0])
  const error = heroDeformError(bigFace, fan, deformDent())
  assert.ok(error.deformedSurface >= 0.5, `the fan fails: ${JSON.stringify(error)}`)
  assert.equal(error.status, 'measured')
  assert.ok(error.centroids < 0.5, `the centroid alone misses the rim: ${JSON.stringify(error)}`)
})

test('the deform gate takes a long face that crosses an impact with its centre outside it', () => {
  // A sliver from x 0 to 80 through the impact: its centroid (53.3, 20, 0) is past the impact's core,
  // so a check that picks faces by centroid saw no sample and passed. Undented, it misses the field by >1 cell.
  const sliver = deformMesh([0, 20, 0, 80, 20.5, 0, 80, 19.5, 0], [0, 1, 2])
  const error = heroDeformError(sliver, sliver, deformDent())
  assert.ok(error.deformedSurface > 1, `the undented sliver fails: ${JSON.stringify(error)}`)
  assert.equal(error.status, 'measured')
  assert.equal(error.faces, 1)
})

test('the deform gate reports no samples as its own state, and skips zero-area faces', () => {
  // Far from the impact nothing is compared, which is not a pass at zero error; nor is a face with no area over it.
  const far = deformMesh([140, 20, 0, 150, 20, 0, 140, 30, 0], [0, 1, 2])
  const none = heroDeformError(far, far, deformDent())
  assert.equal(none.status, 'unsampled', JSON.stringify(none))
  assert.equal(none.deformedSurface, undefined)
  const zero = deformMesh([35, 20, 0, 40, 20, 0, 45, 20, 0], [0, 1, 2])
  const skipped = heroDeformError(zero, bigFace, deformDent())
  assert.deepEqual([skipped.status, skipped.samples, skipped.degenerate], ['unsampled', 0, 1], JSON.stringify(skipped))
  // The bake's gate passes a measurement under half a cell and nothing else.
  assert.equal(deformHolds(none), false)
  assert.equal(deformHolds({ status: 'unmatched', samples: 3 }), false)
  assert.equal(deformHolds({ status: 'measured', deformedSurface: Number.NaN }), false)
  assert.equal(deformHolds({ status: 'measured', deformedSurface: 0.5 }), false)
  assert.equal(deformHolds({ status: 'measured', deformedSurface: 0.4999 }), true)
})

// A look of `filled` cells of one kind, then empty ones, as a baked record holds it.
const uniformLook = (per, filled, size) => {
  const bytes = [], leb = (v) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
  const cells = size[0] * size[1] * size[2]
  if (filled) { leb(filled); leb(1) }
  if (cells > filled) { leb(cells - filled); leb(0) }
  return { size, per, low: [0, 0, 0], palette: [0, 0x0101], runs: Buffer.from(bytes).toString('base64') }
}
const lookRecord = (looks) => ({ name: 'Fixture', size: [4, 4, 4], looks, variants: [{ name: 'red', looks: looks.map((l) => l.palette) }] })

// A look of `size` laid by `fill(x, y, z)` (a kind or 0), as a baked record holds it.
const laidLook = (per, size, fill) => {
  const [w, h, d] = size, bytes = [], leb = (v) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
  let run = 0, kind = -1
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = fill(x, y, z) ? 1 : 0
    if (k === kind) { run++; continue }
    if (run) { leb(run); leb(kind) }
    kind = k; run = 1
  }
  if (run) { leb(run); leb(kind) }
  return { size, per, low: [0, 0, 0], palette: [0, 0x0101], runs: Buffer.from(bytes).toString('base64') }
}
// `singles` cells two apart, each alone (six faces), and `pairs` of two that touch (ten faces) at the end of a row.
const scattered = (per, size, singles, pairs = 0) => {
  const [w] = size, at = new Set()
  let n = 0
  for (let y = 0; y < size[1] && n < singles + pairs; y += 2) for (let z = 0; z < size[2] && n < singles + pairs; z += 2) for (let x = 0; x < w && n < singles + pairs; x += 2) {
    const pair = n >= singles
    if (pair && x !== w - 2) continue
    at.add((y * size[2] + z) * w + x); if (pair) at.add((y * size[2] + z) * w + x + 1)
    n++
  }
  if (n < singles + pairs) throw new Error('scattered: the box is too small')
  return laidLook(per, size, (x, y, z) => at.has((y * size[2] + z) * w + x))
}

test('a look is limited by what it costs a page: its boxes and its exposed faces, not its filled cells', () => {
  // #584: filled cells cost nothing (87% of the Polygon's cabin is inside it); boxes grow the smoother and the dense
  // copies, faces the GPU and the record. Each case failed on the 1,500,000 filled-cell limit or passed it wrongly.
  const part = (size, per = 9) => ({ size, per })
  assert.equal(exposedFaces(Uint16Array.of(1, 1, 0, 1), [4, 1, 1]), 16, 'two that touch (ten faces) and one alone (six)')
  assert.equal(lookWithin([part([5_000_000, 1, 1])], 0), true)
  assert.match(lookOver([part([5_000_001, 1, 1])], 0), /5000001 cells \(most 5000000 a part\)/)
  assert.equal(lookWithin([part([100, 100, 100])], FINE_FACES), true)
  // Faces come in pairs (six a cell, less two for each touch), so 1,000,002 is the first real count over.
  assert.match(lookOver([part([100, 100, 100])], 1_000_001), /1000001 exposed faces \(most 1000000\)/)
  // 12 million in all, counting only the worn parts: per-2 and per-1 levels are never worn.
  assert.equal(lookWithin([part([5_000_000, 1, 1], 4), part([5_000_000, 1, 1]), part([5_000_000, 1, 1], 2)], 0), true)
  assert.match(lookOver([part([5_000_000, 1, 1], 4), part([5_000_000, 1, 1]), part([2_000_001, 1, 1], 8)], 0), /12000001 cells \(most 12000000 in all\)/)
  assert.equal(FINE_PART_CELLS, 5_000_000)
  // A look from the shared world: its parts are kept by the server, and the record's `controls.fine` is dropped
  // when any part is over (its thing is then drawn as its own cells). A part's box holds for every part, worn or not:
  // a page fetches and holds each part the record names.
  const motor = { front: 0, grip: 1, power: 1, top: 1, steer: 1, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 1, feet: [] }
  const kept = (size, per = 9) => ({ size, per, low: [0, 0, 0], kept: 'a'.repeat(64) })
  const shared = (...fine) => controlsOf({ scheme: 'drive', motor, fine })?.fine?.length ?? 0
  assert.equal(shared(kept([200, 125, 200])), 1, 'a 5,000,000 cell part is kept')
  assert.equal(shared(kept([251, 100, 200])), 0, 'a 5,020,000 cell part is not')
  assert.equal(shared(kept([251, 100, 200], 2)), 0, 'nor a 5,020,000 cell part that is not worn')
})

test('a hero whose bake authored no mechanical parts owns none, and loads', async () => {
  // #584: the Polygon is electric, its bake shapes no mechanical parts and writes no `mechanical`; the page refused
  // its hero ("Missing hero mechanical ownership") and drew it without its mesh.
  const owns = await mechanicalOwnership(undefined, [4, 4, 4])
  assert.equal(owns(0, 0, 0) || owns(3, 3, 3), false)
  await assert.rejects(mechanicalOwnership(null, [4, 4, 4]), /Invalid hero mechanical ownership/)
})

test('a baked record is written only when the page will draw the looks it wears', () => {
  const dir = mkdtempSync(join(tmpdir(), 'look-budget-'))
  try {
    const outside = uniformLook(4, 1_000, [100, 50, 50])
    // A cabin of 1,937,500 filled cells in a small box (125 x 124 x 125, 93,250 faces): the old limit refused it.
    const solid = uniformLook(9, 1_937_500, [125, 124, 125])
    writeBakedCar(dir, 'solid', lookRecord([outside, solid]))
    assert.deepEqual(assertPageDrawsLooks(lookRecord([outside, solid]), 'solid').looks[1], { per: 9, size: [125, 124, 125], box: 1_937_500, faces: 93_250 })
    // A part's box: 5,000,000 cells pass, 5,025,000 do not, filled or not.
    writeBakedCar(dir, 'box', lookRecord([outside, uniformLook(9, 10, [200, 125, 200])]))
    assert.throws(() => writeBakedCar(dir, 'big', lookRecord([outside, uniformLook(9, 10, [201, 125, 200])])), /more than the page draws: a part of 201x125x200 is 5025000 cells \(most 5000000 a part\)/)
    // Faces across the worn looks: 1,000,000 pass (166,665 cells alone, one pair), 1,000,002 (166,667 alone) do not.
    const exact = scattered(9, [120, 120, 100], 166_665, 1), over = scattered(9, [120, 120, 100], 166_667)
    assert.equal(assertPageDrawsLooks(lookRecord([exact]), 'exact').faces, 1_000_000)
    writeBakedCar(dir, 'exact', lookRecord([exact]))
    assert.throws(() => writeBakedCar(dir, 'over', lookRecord([over])), /1000002 exposed faces \(most 1000000\)/)
    // The per-2 and per-1 levels are never worn, so their faces do not count: 999,990 worn and 3,006 in the coarse.
    writeBakedCar(dir, 'coarse', lookRecord([scattered(4, [120, 120, 100], 166_665), scattered(2, [40, 40, 40], 501)]))
    // `cars.mjs --primary-only` puts a reused cabin into a fresh record: the outside passes on its own, the two do not.
    const fresh = lookRecord([scattered(4, [120, 120, 100], 100_000), uniformLook(2, 4_000, [100, 50, 50])])
    writeBakedCar(dir, 'fresh', fresh)
    const merged = mergePrimaryWithExistingCabin(fresh, { look: scattered(8, [120, 120, 100], 70_000), variantPalettes: new Map() })
    assert.deepEqual(merged.looks.map((l) => l.per), [4, 8, 2])
    assert.throws(() => writeBakedCar(dir, 'merged', merged), /1020000 exposed faces/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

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

test('trimBoxes seed mirrored occluded faces without overriding explicit materials', () => {
  // Three faces on z=1 and mirrored z=3 (size=[6,4,4], mid=2): face 0 inside box, face 1 mirrored z=3, face 2 outside box.
  const positions = Float32Array.of(
    1, 0, 1, 2, 0, 1, 1, 2, 1,
    1, 0, 3, 2, 0, 3, 1, 2, 3,
    4, 0, 1, 5, 0, 1, 4, 2, 1,
  )
  const indices = Uint32Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8)
  const mask = new Uint8Array(24).fill(MASK_ID.GLASS)
  const trimBoxes = [{ x: [0.5, 2.5], y: [0, 2], z: [0.5, 1.5] }]
  const { labels } = segmentHeroMesh({ positions, indices, size: [6, 4, 4], scale: 1, masks: { right: { W: 6, H: 4, mask } }, trimBoxes })
  assert.deepEqual([...labels], [HERO_LAYER.TRIM_MATTE, HERO_LAYER.TRIM_MATTE, HERO_LAYER.GLASS])
  // Explicit GLB material on face 0 still wins over trimBoxes.
  const metadata = {
    primitives: [{ firstTriangle: 0, triangleCount: 1, material: 0 }, { firstTriangle: 1, triangleCount: 2, material: 1 }],
    materials: [{ material: { extensions: { KHR_materials_transmission: { transmissionFactor: 1 } } } }, { material: {} }],
  }
  const withExplicit = segmentHeroMesh({ positions, indices, size: [6, 4, 4], scale: 1, masks: { right: { W: 6, H: 4, mask } }, metadata, trimBoxes })
  assert.equal(withExplicit.labels[0], HERO_LAYER.GLASS)
  assert.equal(withExplicit.labels[1], HERO_LAYER.TRIM_MATTE)
  // maxLuma restricts trimBoxes to dark-textured faces so adjacent curved paint stays untouched.
  const lumaFiltered = segmentHeroMesh({
    positions, indices, size: [6, 4, 4], scale: 1, masks: { right: { W: 6, H: 4, mask } },
    trimBoxes: [{ x: [0.5, 2.5], y: [0, 2], z: [0.5, 1.5], maxLuma: 0.35 }],
    faceLuma: (f) => (f === 0 ? 0.15 : 0.85),
  })
  assert.deepEqual([...lumaFiltered.labels], [HERO_LAYER.TRIM_MATTE, HERO_LAYER.GLASS, HERO_LAYER.GLASS])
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

test('the legacy exhaust tint needs a curved bore, never a flat insert under the plate', async () => {
  const { decodeMesh, hasCentrePipes } = await import('../page/hero-mesh/format.ts')
  function bumper(curved) {
    const vertices = [], tags = []
    for (const [y,z] of [[-1,-1],[1,-1],[1,1],[-1,1]]) {
      const normal = curved ? [0,y * Math.SQRT1_2,z * Math.SQRT1_2] : [-1,0,0]
      vertices.push(2,13+y,48+z,...normal,0,0)
      tags.push(HERO_LAYER.TRIM_MATTE,0,0,HERO_PART_ID.REAR_BUMPER)
    }
    return decodeMesh(packHeroMesh({ atlas: mesh.atlas, vertices: Float32Array.from(vertices), tags: Uint8Array.from(tags),
      indices: Uint16Array.of(0,1,2,0,2,3), ranges: Uint32Array.of(0,6,HERO_LAYER.TRIM_MATTE,0) }).buffer)
  }
  const size = [182,49,96], pipes = bumper(true)
  assert.equal(hasCentrePipes(bumper(false),size,false,false),false)
  assert.equal(hasCentrePipes(pipes,size,false,false),true)
  assert.equal(hasCentrePipes(pipes,size,false,true),false, 'a front insert stays cool')
})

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
      assert.ok(data.getUint8(corner+16) !== HERO_LAYER.LAMP || data.getUint8(corner+18) !== 0,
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

/** The parts a cut spec makes: BODY is the base shell, ENGINE_BAY its `engineBay`, COCKPIT the hero cabin. */
function collectSpecParts(spec) {
  const parts = new Set([HERO_PART_ID.BODY, HERO_PART_ID.COCKPIT])
  if (spec.engineBay) parts.add(HERO_PART_ID.ENGINE_BAY)
  for (const c of spec.cuts) {
    if (c.targetType === 'part') {
      parts.add(c.target)
      if (c.mirrorTarget !== undefined) parts.add(c.mirrorTarget)
    }
  }
  return parts
}

test('detectVehicleLandmarks and deriveGenericVehicleCuts generate parts 0..=15 for Richter K3 and synthetic sedan', () => {
  const expectedCutParts = [
    HERO_PART_ID.FRONT_BUMPER, HERO_PART_ID.REAR_BUMPER, HERO_PART_ID.HOOD, HERO_PART_ID.TAILGATE,
    HERO_PART_ID.DOOR_FL, HERO_PART_ID.DOOR_FR, HERO_PART_ID.DOOR_RL, HERO_PART_ID.DOOR_RR,
    HERO_PART_ID.GLASS_FIXED, HERO_PART_ID.LAMPS_FRONT, HERO_PART_ID.LAMPS_REAR,
    HERO_PART_ID.FENDER_FL, HERO_PART_ID.FENDER_FR,
  ]

  // 1. Richter K3 [188, 70, 90] using its real reviewed masks + wheels/wells.
  const suvDir = new URL('../sf/masks/suv/', import.meta.url)
  const suvManifest = JSON.parse(readFileSync(new URL('mask.json', suvDir)))
  const suvMasks = Object.fromEntries(
    MASK_VIEWS.map((v) => [v, decodeReviewedHeroMask(v, readFileSync(new URL(`${v}.png`, suvDir)), suvManifest.maskSha256[v])]),
  )
  const k3Wheels = [
    { x: 40.0, y: 14.3, z: 14.2, r: 14.3, ground: 0, width: 10.8 },
    { x: 40.0, y: 14.3, z: 75.8, r: 14.3, ground: 0, width: 10.8 },
    { x: 151.4, y: 14.4, z: 14.2, r: 14.4, ground: 0, width: 10.8 },
    { x: 151.4, y: 14.4, z: 75.8, r: 14.4, ground: 0, width: 10.8 },
  ]
  const k3Wells = [
    { x: 40.0, y: 14.3, r: 14.3, ground: 0 },
    { x: 151.4, y: 14.4, r: 14.4, ground: 0 },
  ]
  const k3Landmarks = detectVehicleLandmarks({ size: [188, 70, 90], wheels: k3Wheels, wells: k3Wells, masks: suvMasks, scale: 4 })
  assert.equal(k3Landmarks.midZ, 45)
  assert.ok(Math.abs(k3Landmarks.rearAxleX - 40.0) < 0.5)
  assert.ok(Math.abs(k3Landmarks.frontAxleX - 151.4) < 0.5)
  assert.ok(k3Landmarks.windshieldFootX > 130 && k3Landmarks.windshieldFootX < 142, `unexpected K3 windshieldFootX ${k3Landmarks.windshieldFootX}`)
  assert.ok(k3Landmarks.beltlineY > 42 && k3Landmarks.beltlineY < 48, `unexpected K3 beltlineY ${k3Landmarks.beltlineY}`)
  const k3Spec = buildRichterK3Cuts(k3Landmarks)
  const k3Parts = collectSpecParts(k3Spec)
  for (let p = 0; p <= HERO_PART_ID.FENDER_FR; p++) assert.ok(k3Parts.has(p), `K3 spec missing partId ${p}`)
  assert.ok(RICHTER_K3_CUTS.grille && RICHTER_K3_CUTS.badges && RICHTER_K3_CUTS.cuts.length === k3Spec.cuts.length)

  // 2. Synthetic low-slung sedan [184, 56, 76] with synthetic left/top GLASS masks (and fallback without masks).
  const sedanSize = [184, 56, 76]
  const sScale = 2
  const leftW = sedanSize[0] * sScale, leftH = sedanSize[1] * sScale
  const leftMask = new Uint8Array(leftW * leftH)
  for (let y = Math.round(7.5 * sScale); y <= Math.round(52 * sScale); y++) {
    for (let x = Math.round(2 * sScale); x <= Math.round(181 * sScale); x++) leftMask[y * leftW + x] = MASK_ID.PAINT
  }
  for (let y = Math.round(36 * sScale); y <= Math.round(50 * sScale); y++) {
    for (let x = Math.round(48 * sScale); x <= Math.round(126 * sScale); x++) leftMask[y * leftW + x] = MASK_ID.GLASS
  }
  const topW = sedanSize[0] * sScale, topH = sedanSize[2] * sScale
  const topMask = new Uint8Array(topW * topH)
  for (let z = Math.round(18 * sScale); z <= Math.round(58 * sScale); z++) {
    for (let x = Math.round(50 * sScale); x <= Math.round(132 * sScale); x++) topMask[z * topW + x] = MASK_ID.GLASS
  }
  const sedanWheels = [
    { x: 38.0, y: 12.2, z: 12.0, r: 12.2, ground: 0, width: 9.2 },
    { x: 38.0, y: 12.2, z: 64.0, r: 12.2, ground: 0, width: 9.2 },
    { x: 147.0, y: 12.2, z: 12.0, r: 12.2, ground: 0, width: 9.2 },
    { x: 147.0, y: 12.2, z: 64.0, r: 12.2, ground: 0, width: 9.2 },
  ]
  const sedanWells = [
    { x: 38.0, y: 12.2, r: 12.2, ground: 0 },
    { x: 147.0, y: 12.2, r: 12.2, ground: 0 },
  ]
  const sedanLandmarks = detectVehicleLandmarks({
    size: sedanSize,
    wheels: sedanWheels,
    wells: sedanWells,
    masks: { left: { W: leftW, H: leftH, mask: leftMask }, top: { W: topW, H: topH, mask: topMask } },
    scale: sScale,
  })
  assert.equal(sedanLandmarks.midZ, 38)
  assert.equal(sedanLandmarks.rearAxleX, 38)
  assert.equal(sedanLandmarks.frontAxleX, 147)
  assert.equal(sedanLandmarks.windshieldFootX, 132)
  assert.equal(sedanLandmarks.beltlineY, 36)

  const sedanSpec = resolveHeroCutSpec('sedan_demo', sedanLandmarks)
  assert.equal(sedanSpec.id, 'sedan_demo')
  assert.equal(sedanSpec.mid, 38)
  assert.ok(sedanSpec.engineBay.x0 < sedanSpec.engineBay.x1 && sedanSpec.engineBay.halfW < 38)
  assert.ok(sedanSpec.wheelArchLiners.innerOffset < sedanSpec.wheelArchLiners.outerOffset && sedanSpec.wheelArchLiners.outerOffset < 38)
  const sedanParts = collectSpecParts(sedanSpec)
  for (let p = 0; p <= HERO_PART_ID.FENDER_FR; p++) assert.ok(sedanParts.has(p), `sedan spec missing partId ${p}`)
  for (const p of expectedCutParts) assert.ok(sedanParts.has(p), `sedan cuts missing partId ${p}`)

  // Also verify geometric fallback with no masks produces valid landmarks & all parts 0..=15.
  const noMaskLandmarks = detectVehicleLandmarks({ size: sedanSize, wheels: sedanWheels, wells: sedanWells, masks: null })
  assert.ok(noMaskLandmarks.windshieldFootX > 100 && noMaskLandmarks.windshieldFootX < 147)
  assert.ok(noMaskLandmarks.beltlineY > 25 && noMaskLandmarks.beltlineY < 45)
  const fallbackSpec = deriveGenericVehicleCuts(noMaskLandmarks)
  const fbParts = collectSpecParts(fallbackSpec)
  for (let p = 0; p <= HERO_PART_ID.FENDER_FR; p++) assert.ok(fbParts.has(p), `fallback spec missing partId ${p}`)
})

test('cut specs the Richter K3 and patrol bake from are unchanged (their bakes stay byte-identical)', () => {
  const sha = (o) => createHash('sha256').update(JSON.stringify(o)).digest('hex')
  // The Richter's spec changed on purpose once (#584): `trimBands`, its black sill (m10).
  assert.equal(sha(buildRichterK3Cuts()), '9741d40f72bddf7c6f00cd19faa2c88a06e63bd2f15af04745be4c93c1caf929')
  assert.equal(sha(buildPatrolCuts()), 'c0ddf8bf37f289079213d61dd6267df43255efc8bde97e019b17206c54a41f55')
})

// The Steiner's landmarks as its 2026-12-05 bake detected them (fine cells, rest grid [185, 56, 82]).
const STEINER_LANDMARKS = Object.freeze({
  size: [185, 56, 82], midZ: 41, rearAxleX: 45.29, frontAxleX: 141.87, windshieldFootX: 133.75, beltlineY: 36.25,
  roofY: 51.75, sillY: 4.5, rearX: 2, frontX: 182.75, wheelRadius: 13.4, wheelInnerOffset: 24.21, wheelOuterOffset: 37.92,
})

test('a two-door rear-engine coupe takes its doors, lid and bumper seam from its source shut lines (#584)', () => {
  const spec = buildSteinerCuts(STEINER_LANDMARKS)
  const cut = (name) => spec.cuts.find((c) => c.name === name)
  const inside = (poly, [u, v]) => {
    let hit = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [ui, vi] = poly[i], [uj, vj] = poly[j]
      if ((vi > v) !== (vj > v) && u < ((uj - ui) * (v - vi)) / (vj - vi) + ui) hit = !hit
    }
    return hit
  }
  // The source's door runs x 71-122 at mid height (the generic four-door B-pillar put its rear edge at x 86).
  const door = cut('front-doors').poly
  assert.ok(inside(door, [73.5, 28]) && !inside(door, [69.5, 28]), 'door rear edge at the source line (x ~71.25 at y 28)')
  assert.ok(inside(door, [120.5, 25]) && !inside(door, [123.5, 25]), 'door front edge at the source line (x ~122)')
  assert.ok(!cut('rear-doors'), 'no rear doors')
  // The fender meets the door at the same line, and gives the bumper everything under the traced seam.
  const fender = cut('front-fenders').poly
  assert.ok(inside(fender, [123.5, 25]) && !inside(fender, [120.5, 25]))
  assert.ok(!inside(fender, [165, 20]) && inside(fender, [165, 25]), 'fender above the bumper seam (y ~22 at x 165)')
  const bumper = cut('front-bumper').poly
  assert.ok(inside(bumper, [165, 20]) && !inside(bumper, [165, 25]) && inside(bumper, [180, 40]), 'bumper below the seam and ahead of the lid')
  // The lid is a V from the windscreen corners to the lamps, not the generic straight-sided hood ending at a height.
  const lid = cut('hood')
  assert.ok(inside(lid.poly, [130, 41]) && inside(lid.poly, [177, 41]) && !inside(lid.poly, [176, 20]) && !inside(lid.poly, [130, 12]))
  assert.ok(lid.bounds[2] <= 20, 'the lid reaches down under its own nose edge')
  // A rear engine: the bay sits behind the rear axle under the decklid, not under the frunk lid.
  assert.equal(spec.engine, 'rear')
  assert.ok(spec.engineBay.x1 < STEINER_LANDMARKS.rearAxleX && spec.engineBay.x0 > STEINER_LANDMARKS.rearX)
  assert.throws(() => deriveGenericVehicleCuts(STEINER_LANDMARKS, { engine: 'boot' }), /front, rear or mid/)
})

test('a four-door car takes its rear doors from traced C- and B-pillar lines, round the arch (#584)', () => {
  // The Kensho Pious: four side doors and a hatch, its rear door's lower rear edge following the arch moulding.
  const landmarks = {
    size: [188, 62, 84], midZ: 42, rearAxleX: 39.7, frontAxleX: 146, windshieldFootX: 140, beltlineY: 39.5,
    roofY: 57, sillY: 6, rearX: 2, frontX: 186, wheelRadius: 12.8, wheelInnerOffset: 26, wheelOuterOffset: 39,
  }
  const spec = buildPiousCuts(landmarks)
  const cut = (name) => spec.cuts.find((c) => c.name === name)
  const inside = (poly, [u, v]) => {
    let hit = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [ui, vi] = poly[i], [uj, vj] = poly[j]
      if ((vi > v) !== (vj > v) && u < ((uj - ui) * (v - vi)) / (vj - vi) + ui) hit = !hit
    }
    return hit
  }
  const rear = cut('rear-doors').poly, front = cut('front-doors').poly
  assert.ok(inside(rear, [44, 34]) && !inside(rear, [40, 34]), 'rear door rear edge at the C-pillar line (x ~42.5 at y 34)')
  assert.ok(inside(rear, [58, 20]) && !inside(rear, [52, 20]), 'rear door edge follows the arch below it')
  assert.ok(inside(rear, [83, 25]) && !inside(rear, [88, 25]) && inside(front, [88, 25]), 'the doors meet at the B-pillar line')
  assert.ok(inside(front, [126, 25]) && !inside(front, [131, 25]), 'front door ends at the hinge line')
  assert.deepEqual([cut('rear-doors').target, cut('rear-doors').mirrorTarget], [HERO_PART_ID.DOOR_RR, HERO_PART_ID.DOOR_RL])
  assert.throws(() => deriveGenericVehicleCuts(landmarks, { doors: 2, shutLines: PIOUS_SHUT_LINES }), /four-door/)
})

test('a car with no badges draws its plate pockets as plates, never the roundel (#584)', () => {
  const size = [188, 62, 84], { ROUNDEL, PLATE_FRONT, PLATE_REAR } = HERO_SUBROLES.BADGE_PLATE
  // The pious's front plate pocket (x ~176, y ~20) drew the Richter's red and blue roundel.
  assert.equal(roleOf(6, [176, 20, 42], size, null, false), PLATE_FRONT)
  assert.equal(roleOf(6, [4, 18, 42], size, null, false), PLATE_REAR)
  // The Richter's own badges stay roundels front and rear.
  assert.equal(roleOf(6, [182, 38, 46], size), ROUNDEL)
  assert.equal(roleOf(6, [4, 18, 42], size), PLATE_REAR)
  assert.equal(roleOf(6, [4, 43, 46], size), ROUNDEL)
})

test('measured cabin seals stand inside a door top that narrows, where copied hand numbers poke through (#584)', () => {
  // A door skin 34 cells out from the centreline below y 30 and 29.8 above (the Steiner's tumblehome at x 76-93).
  const pts = []
  for (let x = 70; x <= 130; x += 0.5) for (let y = 20; y <= 38; y += 0.5) for (const side of [-1, 1]) pts.push(x, y, 41 + side * (y >= 30 ? 29.8 : 34))
  const exterior = { positions: new Float32Array(pts) }
  const size = [185, 56, 82]
  const copied = { top: [[93, 35.2, 32], [76, 35, 32]], foot: [[93, 24, 31.8], [76, 24, 31.8]] }
  assert.ok(heroSealClearance(exterior, size, copied).every((c) => c < 0), 'the patrol numbers poke through')
  const derived = deriveHeroSeals(exterior, size, { columns: [[93, 35.2, 24], [76, 35, 24]], inset: 2.8 })
  assert.deepEqual(derived.top.map(([, , dz]) => dz), [27, 27])
  assert.ok(heroSealClearance(exterior, size, derived).every((c) => Math.abs(c - 2.8) < 1e-6))
  assert.ok(HERO_VEHICLES.steiner.cabin.seals.columns, 'the Steiner measures its seals')
  assert.throws(() => defineHeroVehicles({ x: { ...HERO_VEHICLES.steiner, id: 'x', workbench: { suites: { x: [] }, crops: {} }, cabin: { ...HERO_VEHICLES.steiner.cabin, seals: { ...HERO_VEHICLES.steiner.cabin.seals, top: copied.top } } } }), /both measured columns and hand numbers/)
})

test('hero-shut-lines traces a painted panel gap and matches the Steiner lines it measured', () => {
  // A synthetic pale panel with one dark gap leaning from x 20 (top) to x 26 (bottom).
  const W = 60, H = 80, data = new Uint8Array(W * H * 4).fill(230)
  for (let y = 10; y < 70; y++) { const x = 20 + Math.round((y - 10) / 10); const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 40 }
  const line = traceGap({ W, H, data }, [5, 50, 5, 75], 'vertical')
  assert.deepEqual([line[0], line[line.length - 1]], [[20, 10], [26, 69]])
  assert.deepEqual(toCells(simplify(line, 1.5), { H }), [[5, 17.5], [6.5, 2.75]])
  // On the real source raster, when this machine has it (outside the repository).
  const stage = join(homedir(), '.cache', 'vw-masks', 'steiner', 'stage', 'left-colour.png')
  if (!existsSync(stage)) return
  const { width, height, data: rgba } = readPng(readFileSync(stage))
  const rear = toCells(simplify(traceGap({ W: width, H: height, data: rgba }, [270, 345, 78, 186]), 1.5), { H: height })
  assert.deepEqual(rear, STEINER_SHUT_LINES.door.rear)
})

test('the Caliber Interceptor is a two-door hero with a four-pane cabin, its livery and its patrol kit', () => {
  const spec = buildPatrolCuts()
  assert.equal(spec.doors, 2)
  const parts = collectSpecParts(spec)
  for (const p of spec.requiredParts) assert.ok(parts.has(p), `patrol spec missing partId ${p}`)
  for (const p of [HERO_PART_ID.DOOR_RL, HERO_PART_ID.DOOR_RR]) {
    assert.ok(!spec.requiredParts.includes(p) && !parts.has(p), `a coupe has no rear door part ${p}`)
  }
  // Its cabin is its registry entry's: four panes, no D-pillar baffles, and seals 7.2 cells under the Richter's so
  // they stay below the 39-cell beltline (at the Richter's 45.2 they showed through the door glass).
  const cabin = HERO_VEHICLES.patrol.cabin
  assert.deepEqual([cabin.panes, cabin.dPillarBaffles], [4, false])
  assert.ok(cabin.seals.top.every(([, y], i) => Math.abs(y - (HERO_VEHICLES.suv.cabin.seals.top[i][1] - 7.2)) < 1e-9 && y < 39))
  assert.equal(spec.cabin, undefined, 'the cabin spec lives in the registry, not the cut spec')
  // Dark-chrome tips: every chrome face carries the DARK_CHROME sub-role with UVs HMS1 accepts; the default stays bright.
  const tips = buildHeroExhaustTips(spec.exhaustTips)
  const chrome = tips.triangles.filter((t) => t.layer === 3)
  assert.equal(chrome.length, 2 * 2 * 2 * 16 * 2)
  assert.ok(chrome.every((t) => t.sub === HERO_SUBROLES.CHROME_METAL.DARK_CHROME))
  for (const { ids } of chrome) {
    const [u0, u1, u2] = ids.map((i) => tips.vertices[i].uv.map((x) => Math.round(x * 65535)))
    assert.notEqual((u1[0] - u0[0]) * (u2[1] - u0[1]), (u1[1] - u0[1]) * (u2[0] - u0[0]), 'a dark-chrome face has degenerate UVs')
  }
  assert.ok(buildHeroExhaustTips({ ...spec.exhaustTips, finish: undefined }).triangles.every((t) => t.sub === 0))
  assert.throws(() => buildHeroExhaustTips({ ...spec.exhaustTips, finish: 'gold' }), /finish/)
  assert.equal(spec.badges, false)
  assert.ok(spec.intake.minX > 170 && spec.intake.maxY < 30)
  // Its pose is the one the reviewed masks are bound to, and the bake takes its handling with sport and heavy.
  assert.deepEqual({ ...HERO_VEHICLES.patrol.pose }, { long: 191, pad: 2, fitTall: 0.282, fitWide: 0.397, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 })
  const mask = JSON.parse(readFileSync(new URL('../sf/masks/patrol/mask.json', import.meta.url), 'utf8'))
  for (const key of ['long', 'fitTall', 'fitWide', 'bilateralIters']) assert.equal(mask.projection.pose[key], HERO_VEHICLES.patrol.pose[key])
  assert.equal(heroBakeOptions('patrol').handling, 'patrol')
  assert.equal(heroBakeOptions('coupe'), null)

  // The kit is one bolt-on part; its lenses are LAMP faces with strobe sub-roles, and every face is wound outward.
  const kit = buildHeroEquipment(spec.equipment)
  assert.ok(kit.triangles.every((t) => t.part === HERO_PART_ID.BOLT_ANTENNA))
  const lenses = kit.triangles.filter((t) => t.layer === 4)
  assert.ok(lenses.length >= 16 && lenses.every((t) => Object.values(STROBE_SUBROLE).includes(t.sub)))
  for (const colour of Object.values(STROBE_SUBROLE)) assert.ok(lenses.some((t) => t.sub === colour), `no strobe lens of sub-role ${colour}`)
  for (const { ids } of kit.triangles) {
    const [a, b, c] = ids.map((i) => kit.vertices[i].p)
    const n = kit.vertices[ids[0]].n
    const e = [[b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]]
    const face = [e[0][1] * e[1][2] - e[0][2] * e[1][1], e[0][2] * e[1][0] - e[0][0] * e[1][2], e[0][0] * e[1][1] - e[0][1] * e[1][0]]
    assert.ok(face[0] * n[0] + face[1] * n[1] + face[2] * n[2] > 0, 'an equipment face is wound inward')
  }
  // Mirrored strobes keep their colours: blue on the grille's left, red and blue pods on both rockers.
  const grilleLens = lenses.filter((t) => kit.vertices[t.ids[0]].p[0] > 186)
  assert.deepEqual([...new Set(grilleLens.map((t) => t.sub))].sort(), [STROBE_SUBROLE.red, STROBE_SUBROLE.blue])

  // The record's livery validates, packs its parts and boxes only while worn, and refuses bad input.
  const livery = parseHeroLivery({ ...spec.livery, equipmentParts: [HERO_PART_ID.BOLT_ANTENNA] }, 'patrol.json')
  assert.equal(livery.secondaryParts, (1 << HERO_PART_ID.DOOR_FL | 1 << HERO_PART_ID.DOOR_FR) >>> 0)
  assert.equal(livery.equipmentParts, 1 << HERO_PART_ID.BOLT_ANTENNA)
  const [maskOn, worn, roof, doors] = packLivery(0xffffffff, livery, true)
  assert.equal(maskOn, 0xffffffff)
  assert.equal(worn & 0xffff, livery.secondaryParts)
  assert.ok(worn & (1 << 16) && worn & (1 << 17) && worn >>> 24 === 1)
  assert.deepEqual([roof & 255, roof >>> 8 & 255, roof >>> 16 & 255, roof >>> 24], [53, 104, 49, 58])
  assert.deepEqual([doors & 255, doors >>> 8 & 255, doors >>> 16 & 255, doors >>> 24], [71, 127, 8, 40])
  const [, plain, plainRoof, plainDoors] = packLivery(0xffffffff, livery, false)
  assert.equal(plain & 0x1ffff, 0, 'a plain paint carries no second colour')
  assert.ok(plain & (1 << 17) && plain >>> 24 === 1, 'its grille and blank plates stay the car\'s')
  assert.deepEqual([plainRoof, plainDoors], [0, 0])
  assert.throws(() => parseHeroLivery({ ...spec.livery, variant: 'Bad Name' }, 'x'), /variant/)
  assert.throws(() => parseHeroLivery({ ...spec.livery, roof: [10, 5, 0, 1] }, 'x'), /roof/)
  assert.throws(() => parseHeroLivery({ ...spec.livery, secondaryParts: [16] }, 'x'), /secondaryParts/)
  assert.throws(() => parseHeroLivery({ ...spec.livery, grille: 'chrome' }, 'x'), /grille/)

  // One rule for every spawn path (workbench, street wake, kept car): the record's own paint or the livery's variant
  // wears the livery, its black and its kit; a civilian variant or a Valet colour wears none of them.
  globalThis.location ??= { href: 'http://localhost/' }
  const sha = 'a'.repeat(64)
  const record = { heroMesh: { version: 1, url: `${sha}.hms`, sha256: sha, byteLength: 1 }, heroLivery: { ...spec.livery } }
  // A civilian paint takes the same finish on every path (heroPaintFinish): its own colour, the one most of its
  // outside look's paint cells (kind bit 128) are, never the hero's default white.
  const RED = 16 + 0 * 10 + 4, rgb = palette()
  const outside = Uint16Array.from([0, 9, (RED << 8) | 128 | 12, (RED << 8) | 128 | 12, (3 << 8) | 128 | 12, 3 << 8 | 12])
  const redTint = [rgb[RED * 4], rgb[RED * 4 + 1], rgb[RED * 4 + 2], 1]
  for (const [paint, on, tint] of [[undefined, true], [{ variant: 'patrol' }, true], [{ variant: 'red' }, false, redTint], [{}, false, redTint],
    [{ variant: 'white' }, false, undefined], [{ variant: 'black' }, false, [0.014, 0.015, 0.018, 1]]]) {
    const hero = vehicleHero(record, 'http://localhost/cars/patrol.json', paint, outside)
    assert.equal(hero.liveryOn, on, `paint ${JSON.stringify(paint)} wears the livery: ${hero.liveryOn}`)
    assert.deepEqual(hero.tint, on ? [...spec.livery.primary, 1] : tint, `paint ${JSON.stringify(paint)} tint`)
  }
  assert.equal(vehicleHero(record, 'http://localhost/cars/patrol.json', { variant: 'black' }, outside).paintMaterialId, 4)
  // Bare steel is a finish, not a colour: the brushed alloy with no tint, whatever its silver voxel looks are.
  assert.deepEqual(heroPaintFinish({ variant: 'steel' }, outside), { paintMaterialId: 3 })
  assert.equal(vehicleHero({ heroMesh: record.heroMesh }, 'http://localhost/cars/suv.json', { variant: 'red' }, outside).liveryOn, undefined)
  assert.deepEqual(vehicleHero({ heroMesh: record.heroMesh }, 'http://localhost/cars/suv.json', { variant: 'red' }, outside).tint, redTint)
  // The palette is ordered with grey first. Counting entries instead of cells would repaint the car grey.
  const paintPalette = [(3 << 8) | 128 | 12, (RED << 8) | 128 | 12, 3 << 8 | 12]
  assert.deepEqual(heroPaintFinish({ variant: 'red' }, paintPalette, [1, 2, 20]).tint, redTint, 'in-place paint matches a freshly spawned hero')
  assert.deepEqual(heroPaintFinish({ variant: 'red' }, undefined), {}, 'no outside cells: the hero keeps its own white')
})

test('choosing a podium paint keeps the existing car and restores the selected factory finish', async (t) => {
  globalThis.location ??= { href: 'http://localhost/' }
  const previousFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (cb) => setImmediate(cb)
  t.after(() => { if (previousFrame) globalThis.requestAnimationFrame = previousFrame; else delete globalThis.requestAnimationFrame })
  const pieces = []
  const alive = {
    chunks: () => [], carved: () => false, look: () => ({ parts: pieces }), where: () => ({ at: [5, 5, 5] }),
    heroStatus: () => ({ status: 'ready' }),
    spawn(making) {
      pieces.push({ cell: 0.25, skin: making.fine[0].cells, hero: { ...making.hero, skin: { lampSources: [] } } })
      return { id: 1, alive: true, hero: making.hero }
    },
    vanish() { assert.fail('a paint change despawned the standing car') },
  }
  const host = { pieces: { list: () => pieces }, pose: { x: 0, y: 0, z: 0 } }
  const adapter = createVehicleWorkbenchAdapter({ alive, previewPaint: true, send: () => {} })
  const sha = 'a'.repeat(64), palette = [0, 8], runs = Buffer.from([3, 1]).toString('base64')
  const look = { palette, runs, size: [3, 1, 1], per: 4, low: [0, 0, 0], roles: ['air', 'paint'] }
  const variants = ['white', 'black', 'red'].map((name, i) => ({ name, body: palette, looks: [[0, ((20 + i) << 8) | 8]] }))
  const doc = { name: 'Model', size: look.size, body: { palette, runs }, motor: {}, looks: [look], variants,
    heroMesh: { version: 1, sha256: sha, url: `${sha}.hms`, byteLength: 3 } }
  const car = await adapter.load({ data: doc, url: 'http://localhost/car.json', provenanceUrl: '' }, host)
  const hero = pieces[0].hero
  const changed = car.setVariant('black')
  assert.equal(hero.paintMaterialId, 4, 'black is already painted before another frame')
  await changed
  await adapter.actions.setPaint(car, { material: 2 }, host)
  await adapter.actions.setPaint(car, { material: null }, host)
  assert.equal(hero.paintMaterialId, 4)
  await car.setVariant('red')
  assert.deepEqual(hero.tint, heroPaintFinish({ variant: 'red' }, [(22 << 8) | 136]).tint)
  assert.equal(hero.paintMaterialId, undefined)
  await car.setVariant('white')
  assert.equal(hero.tint, undefined)
  assert.equal(pieces.length, 1)
})

test('a hero is one registry entry: every table reads it, and a missing field throws at load', () => {
  // A registered car missing a required field throws, naming the car and the field.
  const dummy = () => structuredClone({ ...HERO_VEHICLES.patrol, cuts: undefined, modules: undefined, id: 'dummy' })
  for (const field of ['cuts', 'cabin.seals', 'workbench.crops', 'handling.grip', 'glbs']) {
    const car = { ...dummy(), cuts: HERO_VEHICLES.patrol.cuts }
    const path = field.split('.'), last = path.pop()
    delete path.reduce((o, f) => o[f], car)[last]
    assert.throws(() => defineHeroVehicles({ dummy: car }), new RegExp(`Hero vehicle "dummy" is missing required field "${field.replace('.', '\\.')}"`))
  }
  assert.throws(() => defineHeroVehicles({ dummy: { ...dummy(), cuts: HERO_VEHICLES.patrol.cuts, workbench: { suites: {}, crops: { 'podium-wheel': [] } } } }), /crops for shot "podium-wheel"/)
  assert.ok(REQUIRED.includes('cabin.seals') && REQUIRED.includes('workbench.crops'))
  // Every table a hero used to need a line in is read from its entry.
  for (const h of Object.values(HERO_VEHICLES)) {
    assert.equal(CUT_SPECS[h.id], h.cuts, `${h.id} cut spec`)
    assert.equal(CABINS[h.id], h.cabin.look, `${h.id} cabin colours`)
    assert.deepEqual(WHEEL_PRESETS[h.id], wheelLook(h.wheels), `${h.id} wheels, drawn from its wheel spec`)
    assert.equal(HANDLING[h.id], h.handling, `${h.id} handling`)
    assert.ok(Object.keys(h.workbench.suites).every((suite) => WORKBENCH_SUITE_ASSETS[suite] === h.id), `${h.id} suites`)
    // A registered hero with no reviewed mask would bake as a plain car without complaint.
    assert.ok(existsSync(new URL(`../sf/masks/${h.id}/mask.json`, import.meta.url)), `${h.id} has reviewed masks`)
  }
  // The kept library's lines come from the table: a GLB-only car joins when --baked has its GLB, with no line of its own.
  const glbOnly = { ...dummy(), cuts: HERO_VEHICLES.patrol.cuts, glbs: ['dummy-v1.glb'], colours: ['white', 'red'] }
  const heroes = { ...HERO_VEHICLES, dummy: glbOnly }
  const has = (files) => (path) => files.some((f) => path.endsWith(`/${f}`))
  const lines = heroKeptLines(heroes, { shelf: '/shelf', bakedDir: '/baked', exists: has(['dummy-v1.glb']) })
  assert.deepEqual(lines.map((l) => l.id), ['suv', 'dummy'], 'shelf heroes always, GLB-only heroes when their GLB is there')
  assert.deepEqual(lines[1], { id: 'dummy', file: '', name: 'Caliber Interceptor', colours: ['white', 'red'] })
  assert.equal(lines[0].file, '/shelf/3fa7e950af55009f59480a4c.json')
  assert.deepEqual(heroKeptLines(heroes, { shelf: '/shelf', bakedDir: '', exists: () => true }).map((l) => l.id), ['suv'])
})

test('reviewedHeroRecipe loads arbitrary vehicle id folders and returns null cleanly when absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'vw-hero-masks-'))
  try {
    const id = 'coupe_gt'
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    const fakeGlb = Uint8Array.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 1, 2, 3, 4])
    const glbSha = createHash('sha256').update(fakeGlb).digest('hex')
    const paintRgba = MASK_CLASSES.find((c) => c.id === MASK_ID.PAINT).rgba
    const pix = new Uint8Array(4 * 4 * 4)
    for (let i = 0; i < pix.length; i += 4) pix.set(paintRgba, i)
    const png = writePng(4, 4, pix)
    const pngSha = createHash('sha256').update(png).digest('hex')
    const maskSha256 = {}
    for (const view of MASK_VIEWS) {
      writeFileSync(join(dir, `${view}.png`), png)
      maskSha256[view] = pngSha
    }
    const pose = { long: 184, pad: 2, fitTall: 0.31, fitWide: 0.41, bilateralIters: 5 }
    writeFileSync(join(dir, 'mask.json'), JSON.stringify({
      version: 1,
      assetId: id,
      sourceSha256: glbSha,
      projection: { pose, scale: 4, size: [188, 56, 76] },
      maskSha256,
      marks: [],
    }))

    const loaded = reviewedHeroRecipe(id, fakeGlb, { ...pose, flipFront: false, creaseCos: 0.72, symmetrize: true }, { masksRoot: root })
    assert.ok(loaded, 'arbitrary vehicle id folder should load cleanly')
    assert.equal(loaded.id, id)
    assert.equal(loaded.sourceSha256, glbSha)
    assert.deepEqual(Object.keys(loaded.masks).sort(), [...MASK_VIEWS].sort())
    assert.equal(loaded.masks.front.mask[0], MASK_ID.PAINT)

    // Missing id, mismatched GLB hash, and path-traversal ids all return null cleanly.
    assert.equal(reviewedHeroRecipe('nonexistent_car', fakeGlb, { ...pose, flipFront: false, creaseCos: 0.72, symmetrize: true }, { masksRoot: root }), null)
    assert.equal(reviewedHeroRecipe(id, Uint8Array.from([1, 2, 3]), { ...pose, flipFront: false, creaseCos: 0.72, symmetrize: true }, { masksRoot: root }), null)
    assert.equal(reviewedHeroRecipe('../suv', fakeGlb, { ...pose, flipFront: false, creaseCos: 0.72, symmetrize: true }, { masksRoot: root }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** The coarse far exterior (#584): <= 10K shell triangles, nothing from the cabin, bay, liners or rims, published
 * beside heroMesh and resolved by the page. */
function assertHeroLod1(t, bake) {
  const { lod1 } = bake.stats.hero
  t.diagnostic(`lod1=${JSON.stringify(lod1)}`)
  assert.ok(bake.heroLod1Bytes instanceof Uint8Array, 'the hero bake publishes a coarse far exterior')
  validateHeroMesh(bake.heroLod1Bytes)
  const packed = new DataView(bake.heroLod1Bytes.buffer, bake.heroLod1Bytes.byteOffset, bake.heroLod1Bytes.byteLength)
  const vertices = packed.getUint32(8, true), triangles = packed.getUint32(12, true) / 3, first = 32 + 16 * packed.getUint32(16, true)
  assert.deepEqual([triangles, vertices, bake.heroLod1Bytes.length], [lod1.triangles, lod1.vertices, lod1.byteLength])
  assert.ok(triangles > 0 && triangles <= MAX_HERO_LOD1_TRIANGLES, `lod1 has ${triangles} triangles`)
  assert.ok(bake.heroLod1Bytes.length <= MAX_HMS_BYTES)
  let chrome = 0
  for (let i = 0; i < vertices; i++) {
    const at = first + 20 * i
    const [layer, flags, part] = [packed.getUint8(at + 16), packed.getUint8(at + 17), packed.getUint8(at + 19)]
    assert.notEqual(layer, HERO_LAYER.CABIN_SHELL, `lod1 vertex ${i} is cabin shell`)
    assert.ok(part !== HERO_PART_ID.ENGINE_BAY && part !== HERO_PART_ID.COCKPIT, `lod1 vertex ${i} is part ${part}`)
    assert.equal(flags & HERO_FLAG_DOUBLE_SIDED, 0, `lod1 vertex ${i} is a liner or rim flange`)
    if (layer === HERO_LAYER.CHROME_METAL) chrome++
  }
  // The K3's chrome is all procedural grille: without it the kidneys turn flat black across the 26 m switch.
  assert.ok(chrome > 0 && lod1.layers[HERO_LAYER.CHROME_METAL].triangles > 0, `lod1 keeps the chrome grille (${chrome} chrome vertices)`)
  assert.ok(bake.record.heroLod1Charts.length > 0, 'lamps, badges and plates keep their own charts')
  const dir = mkdtempSync(join(tmpdir(), 'vw-k3-lod1-'))
  try {
    writeBakedCar(dir, 'suv', bake.record, { heroBytes: bake.heroBytes, heroSubMeshes: bake.heroSubMeshes ?? null, heroLod1Bytes: bake.heroLod1Bytes })
    const record = JSON.parse(readFileSync(join(dir, 'suv.json')))
    assert.deepEqual(readFileSync(join(dir, record.heroLod1.url)), Buffer.from(bake.heroLod1Bytes))
    globalThis.location ??= { href: 'http://localhost/' }
    const hero = vehicleHero(record, 'http://localhost/cars/suv.json')
    assert.equal(hero.lod1.sha256, record.heroLod1.sha256)
    assert.deepEqual(hero.lod1Charts, bake.record.heroLod1Charts)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const opt = process.argv.indexOf('--glb')
const path = opt < 0 ? (existsSync(DEFAULT_HERO_GLB) ? DEFAULT_HERO_GLB : null) : process.argv[opt + 1]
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
  // With the Richter K3 module pack on disk the engine bay is its own sub-mesh, not exterior triangles.
  const modularBay = typeof hero.modules === 'object' && hero.modules.subs.some(({ slot }) => slot === 'engineBay')
  if (modularBay) {
    assert.ok(!seenParts.has(HERO_PART_ID.ENGINE_BAY), 'a modular bay replaces the procedural one')
    assert.ok(bake.heroSubMeshes?.some(({ slot }) => slot === 'engineBay'), 'the modular bay is published')
  }
  for (let part = 0; part <= HERO_PART_ID.FENDER_FR; part++) {
    if (modularBay && part === HERO_PART_ID.ENGINE_BAY) continue
    assert.ok(seenParts.has(part), `missing authored partId ${part}`)
    assert.ok(hero.parts[part] > 0, `empty triangle count for partId ${part}`)
  }
  assert.deepEqual(bake.record.looks, [], 'reviewed hero bake emits no 2.5 cm fine voxel skin')
  assert.equal(bake.record.detail, undefined, 'reviewed hero bake emits no fine detail atlas')
  assert.equal(bake.record.mechanical, undefined, 'reviewed hero bake emits no fine mechanical bitset')
  assert.ok(!bake.record.body.palette.includes(1292), 'coarse core avoids the reserved steel kind')
  assert.ok(bake.record.heroRestBox?.size?.length === 3, 'reviewed hero bake publishes heroRestBox')
  assertRearReflectorsMatchMask(bake.heroBytes, bake.record.heroRestBox.size)
  assert.ok(hero.byteLength <= MAX_HMS_BYTES)
  assert.ok(hero.immutableBytes <= MAX_HMS_BYTES)
  assert.ok(hero.triangles >= 12_000 && hero.triangles <= MAX_HMS_TRIANGLES)
  // Bake-time panel rim flanges ride beside the exterior without crowding the u16 vertex space.
  assert.ok(hero.panelRimTriangles > 0, 'opening/breakaway panels get rim flanges')
  assert.ok(hero.vertices <= 63_000, `packed vertices ${hero.vertices} exceed 63,000`)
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
  const symmetry = measureLeftRightMaterialSymmetry(bake.heroBytes, bake.record.heroRestBox.size)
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
  assertHeroLod1(t, bake)
  assert.equal(bake.stats.coarseOnly, true, 'reviewed hero bake uses direct 10 cm coarse-core path (#1213)')
  assert.ok(bake.stats.coarseCells >= 2500 && bake.stats.coarseCells < 7500, `coarse core populates 2-cell hollow-cabin 10 cm body cells directly from the mesh (got ${bake.stats.coarseCells})`)
  assert.equal(bake.stats.surfaceCorners, 0, 'no 2.5 cm smooth surface corners emitted')
  assert.equal(bake.stats.cabinCells, 0, 'no 2.5 cm/1.1 cm voxel cabin emitted')
})

// ── Crash stage 2 (#584): the rig's input from a mesh, the shader's rigid parts, hinge, seams and lamp, cold-crash soot ──

/** A mesh of bare vertices: `[x, y, z, layer, subrole, part]` each, positions as half floats (the HMS1 layout). */
function rigMesh(rows) {
  const vertices = new Uint8Array(rows.length * 20)
  const v = new DataView(vertices.buffer)
  rows.forEach(([x, y, z, layer, sub, part], i) => {
    const o = i * 20
    v.setFloat16(o, x, true); v.setFloat16(o + 2, y, true); v.setFloat16(o + 4, z, true); v.setFloat16(o + 6, 1, true)
    v.setUint8(o + 16, layer); v.setUint8(o + 18, sub); v.setUint8(o + 19, part)
  })
  return { vertices }
}
/** Eight corners of a box, all with one layer, subrole and part. */
const boxRows = (lo, hi, layer, sub, part) => [0, 1, 2, 3, 4, 5, 6, 7].map(c =>
  [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2], layer, sub, part])
const P = HERO_PART_ID, CHROME = 3, LAMP = 4, PAINT = 0, TRIM = 2
function frontCar(flip = false) {
  // A car facing +x (or -x when flipped): kidneys either side of z = 45, lamps outboard, hood from the cowl to the lip.
  const x = (n) => flip ? 188 - n : n
  const lohi = (a, b) => [Math.min(x(a[0]), x(b[0])), a[1], a[2]]
  const hilo = (a, b) => [Math.max(x(a[0]), x(b[0])), b[1], b[2]]
  const box = (a, b, ...rest) => boxRows(lohi(a, b), hilo(a, b), ...rest)
  return rigMesh([
    ...box([166, 9, 9], [185, 35, 81], PAINT, 0, P.FRONT_BUMPER),
    ...box([181, 24, 28], [185, 35, 44], CHROME, 0, P.FRONT_BUMPER),
    ...box([181, 24, 46], [185, 35, 62], CHROME, 0, P.FRONT_BUMPER),
    ...box([2, 12, 10], [24, 35, 80], PAINT, 0, P.REAR_BUMPER),
    ...box([137, 35, 17], [183, 45, 73], PAINT, 0, P.HOOD),
    ...box([128, 13, 8], [174, 45, 26], PAINT, 0, P.FENDER_FL),
    ...box([165, 31, 10], [181, 37, 27], LAMP, 1, P.LAMPS_FRONT),
    ...box([165, 31, 63], [181, 37, 80], LAMP, 2, P.LAMPS_FRONT),
    // The left kidney's dark slats and backing, 3 cells behind its chrome; trim further back is not the grille's.
    ...box([178, 26, 30], [181, 33, 42], TRIM, 0, P.FRONT_BUMPER),
    ...box([160, 26, 30], [165, 33, 42], TRIM, 9, P.FRONT_BUMPER),
    ...box([60, 10, 8], [126, 45, 82], PAINT, 0, P.DOOR_FL),
  ])
}

test('paint fairing straightens waves and keeps curvature, a soft character line and a trim barrier', () => {
  // A sheet curved like a door (radius 80 cells), a 25-degree character line at x 40 (one shade group: under the
  // 35-degree split), a trim strip at x 18..21, and 3-degree waves 8 cells long in its normals (#584).
  const step = 1.5, nx = 41, ny = 21, tilt = Math.tan(25 * Math.PI / 180)
  const n = nx * ny, points = new Float32Array(n * 3), truth = new Float32Array(n * 3)
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, x = i * step, y = j * step, r = Math.sqrt(80 * 80 - (y - 15) ** 2)
    points.set([x, y, r - 80 + Math.max(0, x - 40) * tilt], k * 3)
    const gx = x > 40 ? tilt : x === 40 ? tilt / 2 : 0, gy = -(y - 15) / r, l = Math.hypot(gx, gy, 1)
    truth.set([-gx / l, -gy / l, 1 / l], k * 3)
  }
  const strip = (x) => x > 18 && x < 21
  const faces = [], faceOk = []
  for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
    const a = j * nx + i, ok = strip((i + 0.5) * step) ? 0 : 1
    faces.push(a, a + 1, a + nx + 1, a, a + nx + 1, a + nx); faceOk.push(ok, ok)
  }
  const wavy = (amp) => Float32Array.from({ length: n * 3 }, (_, q) => {
    const k = Math.floor(q / 3), x = points[k * 3], y = points[k * 3 + 1], w = amp * Math.PI / 180
    const v = [truth[k * 3] + w * Math.sin(2 * Math.PI * x / 8 + 1.3 * y), truth[k * 3 + 1] + w * Math.cos(2 * Math.PI * y / 8 - 0.7 * x), truth[k * 3 + 2]]
    return v[q % 3] / Math.hypot(...v)
  })
  const input = (normals) => ({
    points, normals, vertex: Int32Array.from({ length: n }, (_, k) => k), paint: Uint8Array.from({ length: n }, (_, k) => +!strip(points[k * 3])),
    faces: Int32Array.from(faces), faceOk: Uint8Array.from(faceOk),
  })
  const errors = (normals) => {
    const out = { interior: 0, line: 0, strip: 0 }
    for (let k = 0; k < n; k++) {
      const x = points[k * 3], y = points[k * 3 + 1]
      if (strip(x) || y < 4 || y > 26) continue
      const e = Math.acos(Math.min(1, normals[k * 3] * truth[k * 3] + normals[k * 3 + 1] * truth[k * 3 + 1] + normals[k * 3 + 2] * truth[k * 3 + 2])) * 180 / Math.PI
      const key = Math.abs(x - 40) <= 3 ? 'line' : Math.min(Math.abs(x - 18), Math.abs(x - 21)) <= 3 ? 'strip' : x > 4 && x < 56 ? 'interior' : null
      if (key) out[key] = Math.max(out[key], e)
    }
    return out
  }
  const waves = wavy(3), before = errors(waves), { normals, stats } = fairPaintNormals(input(waves))
  const after = errors(normals)
  assert.ok(before.interior > 3.5 && before.line > 2.5, JSON.stringify(before))
  assert.ok(after.interior < 0.5 && after.line < 0.5 && after.strip < 0.5, `waves stay or the line melts: ${JSON.stringify(after)}`)
  assert.equal(stats.fitted, stats.paint)
  // A clean sheet comes back as it was: the fit holds the curvature and the character line exactly.
  const clean = errors(fairPaintNormals(input(wavy(0))).normals)
  assert.ok(Math.max(clean.interior, clean.line, clean.strip) < 0.1, JSON.stringify(clean))
  // Trim (not paint) normals never move.
  const fixed = fairPaintNormals(input(waves)).normals
  for (let k = 0; k < n; k++) if (strip(points[k * 3])) for (let a = 0; a < 3; a++) assert.equal(fixed[k * 3 + a], waves[k * 3 + a])
})

test('paint fairing keeps a door handle pocket\'s recess while it straightens the waves round it (#584)', () => {
  // A door sheet with 3-degree waves 8 cells long and a handle pocket 7 x 3 cells, 0.9 cells deep (walls 20-35
  // degrees): the pocket's normals are the recess shading, so they stay; the waves go.
  const step = 0.75, nx = 61, ny = 33, n = nx * ny
  const points = new Float32Array(n * 3), truth = new Float32Array(n * 3), pocket = new Uint8Array(n)
  const cx = 22, cy = 12, rx = 3.5, ry = 1.5, depth = 0.9
  const dip = (x, y) => { const q = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2; return q < 1 ? -depth * Math.cos(Math.PI / 2 * Math.sqrt(q)) ** 2 : 0 }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, x = i * step, y = j * step, e = 1e-3
    points.set([x, y, dip(x, y)], k * 3)
    const gx = (dip(x + e, y) - dip(x - e, y)) / (2 * e), gy = (dip(x, y + e) - dip(x, y - e)) / (2 * e), l = Math.hypot(gx, gy, 1)
    truth.set([-gx / l, -gy / l, 1 / l], k * 3)
    pocket[k] = Math.acos(1 / l) * 180 / Math.PI > 18 ? 1 : 0
  }
  const faces = []
  for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) { const a = j * nx + i; faces.push(a, a + 1, a + nx + 1, a, a + nx + 1, a + nx) }
  const waves = Float32Array.from({ length: n * 3 }, (_, q) => {
    const k = Math.floor(q / 3), x = points[k * 3], y = points[k * 3 + 1], w = 3 * Math.PI / 180
    const v = [truth[k * 3] + w * Math.sin(2 * Math.PI * x / 8 + 1.3 * y), truth[k * 3 + 1] + w * Math.cos(2 * Math.PI * y / 8 - 0.7 * x), truth[k * 3 + 2]]
    return v[q % 3] / Math.hypot(...v)
  })
  const { normals } = fairPaintNormals({ points, normals: waves, vertex: Int32Array.from({ length: n }, (_, k) => k), paint: new Uint8Array(n).fill(1),
    faces: Int32Array.from(faces), faceOk: new Uint8Array(faces.length / 3).fill(1) })
  const angle = (a, k) => Math.acos(Math.min(1, a[k * 3] * truth[k * 3] + a[k * 3 + 1] * truth[k * 3 + 1] + a[k * 3 + 2] * truth[k * 3 + 2])) * 180 / Math.PI
  // How much of each wall's tilt off the door survives (1: all of it), worst wall.
  const tilt = (a, k) => Math.acos(Math.min(1, a[k * 3 + 2]))
  let wall = Infinity, flat = 0, walls = 0
  for (let k = 0; k < n; k++) {
    const x = points[k * 3], y = points[k * 3 + 1]
    if (pocket[k]) { wall = Math.min(wall, tilt(normals, k) / tilt(truth, k)); walls++ }
    else if (Math.hypot((x - cx) / (rx + 6), (y - cy) / (ry + 6)) > 1 && x > 6 && x < 39 && y > 4 && y < 20) flat = Math.max(flat, angle(normals, k))
  }
  assert.ok(walls > 10, `${walls} pocket wall vertices`)
  assert.ok(wall > 0.8, `a pocket wall kept ${(wall * 100).toFixed(0)}% of its tilt: the recess shading is gone`)
  assert.ok(flat < 0.6, `waves stay on the door round the pocket: ${flat.toFixed(2)} degrees`)
})

test('lens fairing draws a crumpled lamp lens as the smooth lens it is, stepped sheets included (#584)', () => {
  // A tail-lamp lens 40 x 24 cells on a dome of radius 60, its vertices crumpled by up to 0.12 cells across the
  // surface as reduced GLB lenses are (their facets fold 10-20 degrees between neighbours, which drew as foil), and
  // its right half stepped 0.8 cells back like the steiner's tail bar (two sheets joined by a wall).
  const nx = 41, ny = 25, R = 60, positions = [], truth = []
  const hash = (i, j) => { const h = Math.sin(i * 127.1 + j * 311.7) * 43758.5453; return h - Math.floor(h) - 0.5 }
  const vertex = (x, y, back, e) => {
    const z = Math.sqrt(R * R - x * x - y * y) - back, up = [x / R, y / R, (z + back) / R]
    positions.push(x + up[0] * e, y + up[1] * e, z + up[2] * e)
    truth.push(...up)
    return positions.length / 3 - 1
  }
  const grid = []
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) grid.push(vertex(i - 20, j - 12, i > 20 ? 0.8 : 0, 0.24 * hash(i, j)))
  const indices = []
  for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
    if (i === 20) continue
    const a = j * nx + i
    indices.push(a, a + 1, a + nx + 1, a, a + nx + 1, a + nx)
  }
  // The wall between the sheets: column 20 at the front, column 21 at the back.
  const wall = Array.from({ length: ny }, (_, j) => vertex(0.5, j - 12, 0.8, 0))
  for (let j = 0; j + 1 < ny; j++) { const f = j * nx + 20, w = wall[j]; indices.push(f, w, wall[j + 1], f, wall[j + 1], f + nx) }
  for (let j = 0; j + 1 < ny; j++) { const w = wall[j], k = j * nx + 21; indices.push(w, k, k + nx, w, k + nx, wall[j + 1]) }
  const faces = Array.from({ length: indices.length / 3 }, (_, f) => f)
  const fair = fairLensNormals({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices), faces })
  // The facets' own area normals, what a lens drew before.
  const raw = new Map()
  for (const f of faces) {
    const [a, b, c] = [0, 1, 2].map((k) => indices[f * 3 + k]), p = (v) => positions.slice(v * 3, v * 3 + 3)
    const u = p(b).map((x, k) => x - p(a)[k]), w = p(c).map((x, k) => x - p(a)[k])
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
    for (const v of [a, b, c]) raw.set(v, (raw.get(v) ?? [0, 0, 0]).map((x, k) => x + n[k]))
  }
  const off = (n, v) => Math.acos(Math.min(1, (n[0] * truth[v * 3] + n[1] * truth[v * 3 + 1] + n[2] * truth[v * 3 + 2]) / Math.hypot(...n))) * 180 / Math.PI
  // A lens sheet's vertices a radius (8 cells) or more from its outline see round themselves; nearer the outline
  // and the step, the mean is one-sided and holds within half the crumple.
  let worstRaw = 0, inside = 0, outline = 0
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const v = grid[j * nx + i], edge = Math.min(i, j, nx - 1 - i, ny - 1 - j, Math.abs(i - 20.5) - 0.5) < 8
    worstRaw = Math.max(worstRaw, off(raw.get(v), v))
    if (edge) outline = Math.max(outline, off(fair.get(v), v)); else inside = Math.max(inside, off(fair.get(v), v))
  }
  assert.ok(worstRaw > 6, `the fixture is crumpled: ${worstRaw.toFixed(1)} degrees`)
  // Three passes (LENS_FAIRING) reach past one radius, so the outline still pulls a little inside it: 1.9 degrees.
  assert.ok(inside < 2, `a faired lens normal a radius inside the outline is ${inside.toFixed(2)} degrees off the lens`)
  assert.ok(outline < worstRaw / 2, `a faired lens normal near the outline or the step is ${outline.toFixed(2)} degrees off the lens`)
})

test('lens fairing keeps a thin tail bar\'s face flat between its bevels (#584)', () => {
  // A tail bar 48 cells long whose flat face is 3 cells tall between bevels turning to 75 degrees over 1.5 cells,
  // crumpled by up to 0.12 cells. A quadric fitted to the positions within the 8-cell reach bent over the bevels
  // and tilted the face 23 degrees (white veins across the steiner's bar).
  const hash = (i, j) => { const h = Math.sin(i * 127.1 + j * 311.7) * 43758.5453; return h - Math.floor(h) - 0.5 }
  const bevel = Array.from({ length: 7 }, (_, k) => { const a = (k / 6) * 75 * Math.PI / 180; return { y: -1.5 - 1.5 * Math.sin(a) / 1.3, z: -1.5 * (1 - Math.cos(a)), n: [0, -Math.sin(a), Math.cos(a)] } }).reverse()
  const face = Array.from({ length: 5 }, (_, k) => ({ y: -1.5 + (k + 1) * 0.5, z: 0, n: [0, 0, 1] }))
  const profile = [...bevel, ...face, ...bevel.slice().reverse().map((r) => ({ y: -r.y, z: r.z, n: [0, -r.n[1], r.n[2]] }))]
  const nx = 97, positions = [], indices = []
  profile.forEach((r, j) => { for (let i = 0; i < nx; i++) { const e = 0.24 * hash(i, j); positions.push(i * 0.5, r.y + r.n[1] * e, r.z + r.n[2] * e) } })
  for (let j = 0; j + 1 < profile.length; j++) for (let i = 0; i + 1 < nx; i++) { const a = j * nx + i; indices.push(a, a + 1, a + nx + 1, a, a + nx + 1, a + nx) }
  const fair = fairLensNormals({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices), faces: Array.from({ length: indices.length / 3 }, (_, f) => f) })
  let worst = 0
  profile.forEach((r, j) => { if (r.z === 0) for (let i = 10; i < nx - 10; i++) worst = Math.max(worst, Math.acos(Math.min(1, fair.get(j * nx + i)[2])) * 180 / Math.PI) })
  assert.ok(worst < 10, `the bar's face tilts ${worst.toFixed(1)} degrees`)
})

test('rear lens fairing keeps a moulded rib\'s walls on crease-split shade groups (#584)', () => {
  // A tail lamp lens 40 cells wide and 20 tall, crumpled by up to 0.12 cells, with a rib 1.2 cells proud along its
  // middle whose walls stand at about 67 degrees (the patrol's twin rings and inner slats). The bake fairs the chart's
  // shade groups, split at creases as the drawn normals are; fairing the exterior's shared vertices gave both walls
  // and the flat lens one mean normal, and the rings faired away into a flat sheet that reflected as a grey wash.
  const hash = (i, j) => { const h = Math.sin(i * 127.1 + j * 311.7) * 43758.5453; return h - Math.floor(h) - 0.5 }
  const rows = [0, 2, 4, 6, 8, 9, 9.5, 10.5, 11, 12, 14, 16, 18, 20]
  const lift = (y) => (y <= 9 || y >= 11 ? 0 : y < 9.5 ? (y - 9) * 2.4 : y <= 10.5 ? 1.2 : (11 - y) * 2.4)
  const crease = new Set([5, 6, 7, 8])
  const nx = 41, x = (i) => i
  const build = (split) => {
    const groups = new Map(), faces = []
    const group = (i, j, side) => {
      const key = `${i},${j},${split && crease.has(j) ? side : 0}`
      if (!groups.has(key)) groups.set(key, { p: [x(i), rows[j], lift(rows[j]) + 0.24 * hash(i, j)], transferred: null, row: j, side })
      return groups.get(key)
    }
    for (let j = 0; j + 1 < rows.length; j++) for (let i = 0; i + 1 < nx; i++) {
      for (const tri of [[[i, j], [i + 1, j], [i + 1, j + 1]], [[i, j], [i + 1, j + 1], [i, j + 1]]]) {
        const fans = tri.map(([a, b]) => ({ group: group(a, b, b === j ? 1 : 0) }))
        faces.push({ layer: 4, centroid: [x(i) + .5, rows[j], 0], fans })
      }
    }
    fairRearLenses(faces, [200, 60, 80])
    return [...groups.values()]
  }
  // The steep wall's facing, off the lens's own +z, at the wall rows' wall-side groups away from the ends.
  const wallTilt = (groups, split) => {
    let least = 90
    const wall = { 5: 1, 6: 0, 7: 1, 8: 0 }
    for (const g of groups) if (g.row in wall && (!split || g.side === wall[g.row])) {
      if (g.p[0] < 8 || g.p[0] > 32) continue
      least = Math.min(least, Math.acos(Math.min(1, g.transferred[2])) * 180 / Math.PI)
    }
    return least
  }
  const kept = wallTilt(build(true), true), shared = wallTilt(build(false), false)
  assert.ok(shared < 35, `the fixture discriminates: shared vertices blur the walls to ${shared.toFixed(1)} degrees`)
  assert.ok(kept > 50, `a faired rib wall faces ${kept.toFixed(1)} degrees off the lens`)
  // Away from the rib, the crumple is gone.
  let flat = 0
  for (const g of build(true)) if (g.row <= 2 && g.p[0] > 10 && g.p[0] < 30) flat = Math.max(flat, Math.acos(Math.min(1, g.transferred[2])) * 180 / Math.PI)
  assert.ok(flat < 2, `the flat lens away from the rib is ${flat.toFixed(2)} degrees off`)
})

test('the crash rig finds each kidney, each headlamp, the hood hinge and the fenders\' rear edge', () => {
  const rig = heroCrashRig(frontCar())
  assert.equal(rig.length, CRASH_RIG_IN_FLOATS)
  // Kidneys: the bumper chrome split at its lateral middle, low side first, as box centre and half extent; the left
  // one deepened to its slats and backing (x 178), not to the trim 16 cells back.
  assert.deepEqual([...rig.slice(0, 6)], [181.5, 29.5, 36, 3.5, 5.5, 8])
  assert.deepEqual([...rig.slice(6, 12)], [183, 29.5, 54, 2, 5.5, 8])
  // Headlamps by subrole.
  assert.deepEqual([...rig.slice(12, 15)], [173, 34, 18.5])
  assert.deepEqual([...rig.slice(18, 21)], [173, 34, 71.5])
  // Hood: hinge 137 and lip 183 along +x, lateral 17..73, top 45, axis code 0; fenders end at 128, the doors at 60.
  assert.deepEqual([...rig.slice(24, 32)], [137, 183, 17, 73, 45, 0, 128, 60])
  // Facing -x: the along coordinate is negated, so the hinge still comes before the lip.
  const back = heroCrashRig(frontCar(true))
  assert.deepEqual([...back.slice(24, 32)], [-51, -5, 17, 73, 45, 1, -60, -128])
  assert.deepEqual([...back.slice(0, 3)], [6.5, 29.5, 36])
  // A sub-mesh with neither bumper (cockpit, engine bay) has no rig; a car with no chrome has no kidneys.
  assert.equal(heroCrashRig(rigMesh(boxRows([0, 0, 0], [9, 9, 9], PAINT, 0, P.COCKPIT))), null)
  const plain = heroCrashRig(rigMesh([
    ...boxRows([166, 9, 9], [185, 35, 81], PAINT, 0, P.FRONT_BUMPER), ...boxRows([2, 12, 10], [24, 35, 80], PAINT, 0, P.REAR_BUMPER)]))
  assert.ok(plain.slice(0, 24).every(v => v === 0), 'no kidneys, lamps: every group absent')
  assert.ok(Number.isNaN(plain[CRASH_RIG_IN_FLOATS - 2]), 'no fenders: no feather')
  assert.ok(Number.isNaN(plain[CRASH_RIG_IN_FLOATS - 1]), 'no doors: no cabin')
})

test('the hero shader moves rigid parts, the hood and the seams with one function for both frames', () => {
  const src = HERO_SHADER
  assert.match(src, /rig: array<vec4f, 24>/)
  assert.doesNotMatch(HERO_SHADOW_WGSL, /surface: vec4f/, 'surface state belongs only to the colour instance')
  assert.equal(HERO_INSTANCE_BYTES, 480 + CRASH_RIG_OUT_FLOATS * 4, 'the instance carries the whole rig, carved dirty AABB, restSize, coarse occupancy transform, windscreen frit bounds, driver door swing hinge and surface state (zero legacy Deform structs)')
  // #1137: ceramic frit frames each car's own measured windscreen with smooth normal gating, never Richter's hardcoded .614/.874 box or a hard forwardN > .3 cliff.
  assert.match(src, /windscreen0: vec4f, windscreen1: vec4f/)
  assert.match(src, /smoothstep\(\.04, \.14, forwardN\)/)
  assert.doesNotMatch(src, /forwardN > \.3/)
  assert.doesNotMatch(src, /\.874\*size\.y|\.614\*size\.y/)
  // Current and previous position share crashMove, so a rigid kidney never smears under TAA.
  assert.match(src, /if \(crashActive\(\)\) \{ bent = crashMove\(p, n, tags\); \}/)
  assert.match(src, /prev = view\.prevVP \* \(obj\.prevWorldMat \* vec4f\(bent\.pos, 1\)\);/)
  assert.doesNotMatch(src, /crashPosition\(|deformSmooth\(|deformPosition\(/)
  // A rigid group's normal turns with its rotation, not with the field's gradient.
  assert.match(src, /return DeformResult\(obj\.crash\.xyz \+ moved \* obj\.crash\.w, r \* n, 0\.0, 0\.0\);/)
  // The hood lifts by t (0 at the hinge) times the corners' lifts, which the core caps.
  assert.match(src, /let t = clamp\(\(along - hood\.x\) \/ span, 0\.0, 1\.0\);/)
  assert.match(src, /let lift = t \* mix\(hood\.z, hood\.w, s\);/)
  // An opened front panel's inner face draws as dark primed steel instead of letting the eye through the car.
  assert.match(src, /&& !crashOpened\(in\)\) \{ return 0u; \}/)
  assert.match(src, /let matteBack = !front && \(\(obj\.sizeMode\.w & 4u\) != 0u \|\| m\.charAmt > 0\.5 \|\| openedBack\);/)
  // Option A-Lean (#1141): 27-297 tap supportedCell and 3D baseline texture are deleted; Early-Z solid entry points have zero discard.
  assert.match(src, /liveDirtyLo: vec4f, liveDirtyHi: vec4f/)
  assert.match(src, /obj\.liveDirtyLo\.w > 0\.5 && \(any\(in\.rest < obj\.liveDirtyLo\.xyz\) \|\| any\(in\.rest > obj\.liveDirtyHi\.xyz\)\)/)
  assert.doesNotMatch(src, /fn supportedCell\(/)
  assert.doesNotMatch(src, /var baseline: texture_3d<u32>/)
  for (const fn of ['colourSolid', 'colourVelSolid', 'auxSolid']) {
    const idx = src.indexOf(`@fragment fn ${fn}(`)
    assert.ok(idx >= 0, `missing Early-Z solid entry point ${fn}`)
    const nextFrag = src.indexOf('@fragment fn ', idx + 12)
    const body = nextFrag > idx ? src.slice(idx, nextFrag) : src.slice(idx, idx + 400)
    assert.doesNotMatch(body, /\bdiscard\b/, `${fn} must contain zero discard for Early-Z`)
    assert.doesNotMatch(body, /occStatus|textureLoad\(occupancy/, `${fn} must never sample occupancy`)
  }
})

test('each car\'s lamp signature packs into parts.y with zero as the old look, and the shader reads every style (#584)', async () => {
  const { LAMP_HEAD, LAMP_TAIL, LAMP_NO_BROW, LAMP_AUX_WHITE, LAMP_HEAD_SHIFT, LAMP_TAIL_SHIFT, LIVERY_ON, LIVERY_BLANK_PLATES, LIVERY_GRILLE_SHIFT, packLamps, parseHeroLamps } = await import('../page/hero-livery.ts')
  const { HERO_VEHICLES, DEFAULT_HERO_LAMPS, heroLamps } = await import('../sf/hero-vehicles.mjs')
  // A record baked before heroLamps draws the Richter's look, and so does the Richter's own entry.
  assert.equal(packLamps(undefined), 0)
  assert.equal(packLamps(parseHeroLamps(heroLamps('suv'), 'suv.json')), 0)
  assert.equal(packLamps(parseHeroLamps(heroLamps('steiner'), 'steiner.json')), (LAMP_HEAD.ring << LAMP_HEAD_SHIFT | LAMP_NO_BROW | LAMP_AUX_WHITE | LAMP_TAIL.bar << LAMP_TAIL_SHIFT) >>> 0)
  assert.equal(packLamps(parseHeroLamps(heroLamps('patrol'), 'patrol.json')), (LAMP_HEAD.strip << LAMP_HEAD_SHIFT | LAMP_NO_BROW | LAMP_AUX_WHITE | LAMP_TAIL.rings << LAMP_TAIL_SHIFT) >>> 0)
  // Bits 18-23 never touch the livery's: second-colour parts, LIVERY_ON, blank plates, the grille byte.
  const all = packLamps({ head: 'strip', brow: false, aux: 'white', tail: 'bar' }) | (3 << LAMP_HEAD_SHIFT) | (3 << LAMP_TAIL_SHIFT)
  assert.equal(all & (0xffff | LIVERY_ON | LIVERY_BLANK_PLATES | (0xff << LIVERY_GRILLE_SHIFT)), 0)
  // Every hero's lamps parse; a car with none gets the plain default; a bad record throws naming it.
  for (const id of Object.keys(HERO_VEHICLES)) assert.ok(parseHeroLamps(heroLamps(id), `${id}.json`))
  assert.deepEqual(DEFAULT_HERO_LAMPS, { head: 'strip', brow: false, aux: 'white', tail: 'bar' })
  assert.throws(() => parseHeroLamps({ head: 'kidney', brow: false, aux: 'white', tail: 'bar' }, 'x.json'), /Invalid heroLamps for x.json: head/)
  const src = HERO_SHADER
  for (const piece of ['fn ringOptics(', 'fn stripOptics(', 'fn headOptics(', `== ${LAMP_TAIL.rings}u`, `== ${LAMP_TAIL.bar}u`, `& ${LAMP_AUX_WHITE}u`, `& ${LAMP_NO_BROW}u`]) assert.ok(src.includes(piece), `the shader reads ${piece}`)
  // Both headlamp branches, intact and smashed, draw the car's own signature.
  assert.equal(src.split('headOptics(uv, outward, lensAspect, parallax, footprint)').length - 1, 2)
  assert.ok(!src.includes('let optics = frontOptics('))
})

test('a smashed front headlamp shades as a cracked lens over broken internals, the tail lamps keep their cavity', () => {
  const src = HERO_SHADER
  const lamp = src.slice(src.indexOf('if (shattered && !rear) {'), src.indexOf('} else if (shattered) {'))
  assert.ok(lamp.length > 200, 'the front shattered branch exists ahead of the rear one')
  for (const piece of ['lampShards(vec2f(outward, uv.y), lampAA)', 'headOptics(uv, outward, lensAspect, parallax, footprint)', 'm.coat = 0.75 * (1.0 - gone)', 'm.normal = normalize(m.normal + tUnit * tilt.x + bUnit * tilt.y)']) {
    assert.ok(lamp.includes(piece), `the smashed lamp uses ${piece}`)
  }
  assert.match(src, /fn lampShards\(q: vec2f, aa: f32\) -> vec4f \{/)
})

test('a cold crash leaves no soot, and debug views draw no smoke', () => {
  assert.equal(ENGINE_FIRE, 0.78)
  const living = readFileSync(new URL('../page/living/controller.ts', import.meta.url), 'utf8')
  // The blow's heat deposit (the only one outside a fire) waits for the engine to burn.
  const deposit = living.indexOf('w.piece.hero.skin.heat.owe(at')
  const gate = living.lastIndexOf('if (w.piece.hero && speed > 50', deposit)
  assert.ok(gate > 0 && deposit > gate && deposit - gate < 400, 'the blow deposit sits under its gate')
  assert.match(living.slice(gate, deposit), /engineLevel\(state\.hoodDamage, chassisOf\(thing\), state\.health\) >= ENGINE_FIRE/)
  const overlays = readFileSync(new URL('../page/main/frame-overlays.ts', import.meta.url), 'utf8')
  assert.match(overlays, /if \(!indoors && !off\.has\('puffs'\) && \(falling\?\.debugView \?\? 'beauty'\) === 'beauty'\) \{\s*drawPuffs = smoke\.prepare\(/)
  assert.match(overlays, /if \(drawPuffs && smoke\) \{[^]*?name: 'post-puffs'[^]*?=> smoke\.record\(pass, useReact\)/)
  const puffs = readFileSync(new URL('../page/puffs.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(puffs, /if \(level < 0\.78\)|\(level - 0\.78\)/, 'puffs read the fire stage from ENGINE_FIRE')
})

// ── Crash stage 2 polish (#584): bumper crease, hood gap, lamp, door notch, kidney trim, rig cache ──

test('the bumper cover springs back by position only, so a crease\'s split vertices never tear apart', () => {
  const src = HERO_SHADER
  assert.match(src, /bent\.pos -= \(bent\.pos - p\) \* min\(seam\.y, seam\.x \/ max\(len, 1e-4\)\);/)
  assert.doesNotMatch(src, /bent\.pos \+= bent\.norm \* min\(seam\.y/, 'no pop along the vertex normal')
  // The rule itself: two vertices of one crease (same rest point and field move, different normals) land together,
  // and the spring back is the gain of the move, capped (fine cells), and never past the rest point.
  const pop = (rest, bentPos, gain, cap) => {
    const d = bentPos.map((v, a) => v - rest[a]), len = Math.hypot(...d), k = Math.min(gain, cap / Math.max(len, 1e-4))
    return bentPos.map((v, a) => v - d[a] * k)
  }
  const rest = [10, 5, 3], moved = [8, 5.4, 3.2]
  const a = pop(rest, moved, 0.12, 0.6), b = pop(rest, moved, 0.12, 0.6)
  assert.deepEqual(a, b)
  const back = Math.hypot(...a.map((v, i) => v - moved[i])), len = Math.hypot(...moved.map((v, i) => v - rest[i]))
  assert.ok(Math.abs(back - Math.min(0.12 * len, 0.6)) < 1e-9)
  const far = pop(rest, [-40, 5, 3], 0.12, 0.6)
  assert.ok(Math.abs(Math.hypot(...far.map((v, i) => v - [-40, 5, 3][i])) - 0.6) < 1e-9, 'the cap holds on a deep crush')
})

test('the cabin around the doors follows the doors\' still rule, feathered at the fenders and behind the doors', () => {
  const src = HERO_SHADER
  assert.match(src, /let isCabin = !isDoor && !isFender && !isFrontEnd && obj\.rig\[19\]\.w > 1\.5;/)
  assert.match(src, /if \(\(isDoor \|\| \(isFender && obj\.rig\[19\]\.w > 0\.5\) \|\| isCabin\) && seam\.w > seam\.z\) \{/)
  assert.match(src, /if \(isCabin\) \{ free = max\(free, smoothstep\(0\.0, 1\.0, \(obj\.rig\[19\]\.z - along\) \/ feather\)\); \}/)
  // The body (sill, pillars), glass and mirrors are cabin; the bumper, hood, front lamps and engine bay are not.
  const front = src.slice(src.indexOf('let isFrontEnd ='), src.indexOf('let isCabin ='))
  for (const part of ['FRONT_BUMPER', 'HOOD', 'LAMPS_FRONT', 'ENGINE_BAY']) assert.ok(front.includes(`== ${P[part]}u`), `${part} is front end`)
  for (const part of ['BODY', 'GLASS_FIXED', 'BOLT_MIRROR_L']) assert.ok(!front.includes(`== ${P[part]}u`), `${part} is cabin`)
})

test('an opened panel\'s inner face is primed grey steel in soft shadow, never a flat black slot', () => {
  const src = HERO_SHADER
  assert.doesNotMatch(src, /m\.ao \*= 0\.45/)
  const opened = src.slice(src.indexOf('if (openedBack) {'), src.indexOf('let n = m.normal;', src.indexOf('if (openedBack) {')))
  assert.match(opened, /m\.ao \*= 0\.7;/)
  assert.match(opened, /m\.metal = 0\.35;/)
})

test('patrol light sources follow each baked lens, the shared double flash and equipment visibility', () => {
  const kit = buildHeroEquipment(buildPatrolCuts().equipment)
  const lens = kit.triangles.filter(t => t.layer === HERO_LAYER.LAMP)
  const { vertices } = rigMesh(kit.vertices.map(v => [...v.p, v.layer, v.sub, v.part]))
  const indices = new Uint16Array(lens.flatMap(t => t.ids))
  const ranges = lens.map((t,i) => ({ layer: t.layer, subrole: t.sub, first: i*3, count: 3 }))
  const sources = heroLampSources({ vertices, indices: new Uint8Array(indices.buffer), ranges }, 40)
  assert.equal(sources.length, 10) // Four coloured roof sections, two grille and four sill lenses.
  const reds = sources.filter(s => s.sub === STROBE_SUBROLE.red)
  assert.deepEqual(reds.map(s => s.position[0]).sort((a,b) => a-b), [89,116.75,116.75,187.875])
  assert.deepEqual(reds.map(s => s.phase).sort(), [0,1,1,1])
  const first = 0.8 * 0.05
  for (const [t, bits] of [[first,1], [0.8*.13,0], [0.8*.2,1], [first+.2,8], [first+.4,4], [first+.6,2], [first+.8,1]]) {
    assert.equal(patrolPulseMask(t), bits)
  }
  const car = { skin: { lampSources: sources }, worldMat: [.25,0,0,0, 0,.25,0,0, 0,0,.25,0, 10,5,-3,1] }
  const emitted = []
  const sink = { addPoint: (...args) => emitted.push(args) }
  emitWorkbenchLamps(car, sink, patrolPulseMask(first+.6), 1)
  assert.equal(emitted.length, 4) // Red and amber on the low-Z side, including the red grille lens.
  assert.ok(emitted.some(([x,y,z,r,g,b]) => x === 10+187.875/4+1 && y === 5+25.5/4 && z === -3+30.75/4 && r > g && r > b))
  for (const patch of [{ wrecked: true }, { ejected: true }, { partMask: 0 }]) emitWorkbenchLamps({ ...car, ...patch }, sink, 15, 1)
  emitWorkbenchLamps(car, sink, 15, 0)
  assert.equal(emitted.length, 4)
})

test('head and tail light spill follows the four individual lens gains, including a broken corner', () => {
  const { FL, FR, RL, RR } = HERO_SUBROLES.LAMP
  const lampSources = [FL, FR, RL, RR].map((sub,i) => ({
    position: [i,0,0], normal: [0,1,0], colour: sub <= FR ? [1,.94,1] : [1,.02,.015],
    phase: 0, part: sub <= FR ? HERO_PART_ID.LAMPS_FRONT : HERO_PART_ID.LAMPS_REAR, sub,
  }))
  const car = { skin: { lampSources }, worldMat: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], lampMask: [-1,1,0,.5] }
  const emitted = []
  emitWorkbenchLamps(car, { addPoint: (...args) => emitted.push(args) }, 0, 1)
  assert.deepEqual(emitted.map(([x,y,z,r]) => [x,y,z,r]), [[1,1,0,1.7], [3,1,0,.85]])
})

test('a wreck or parked patrol car\'s strobes are dark, as its lamps are', () => {
  const src = HERO_SHADER
  const strobes = src.slice(src.indexOf('#584 patrol strobes'), src.indexOf('} else if (sub <= 4u) {'))
  // Mode bit 4 (ejected panel), 1 << 16 (WRECKED), and 1 << 17 (STROBES_OFF: parked/inactive) all zero the strobes.
  assert.match(strobes, /let live = select\(1\.0, 0\.0, \(obj\.sizeMode\.w & 196612u\) != 0u\);/)
  assert.match(strobes, /m\.emission = lens\*\(\.55 \+ 5\.5\*flash\)\*knobs\.lamps0\.x\*live;/)
})

test('only a live patrol car being driven emits living emergency flashers, never parked or civilian interceptors', () => {
  assert.equal(shouldEmitPatrolFlashers(false, true, true), false, 'parked patrol car stays dark')
  assert.equal(shouldEmitPatrolFlashers(false, true, false), false, 'parked civilian interceptor stays dark')
  assert.equal(shouldEmitPatrolFlashers(true, true, false), false, 'driven civilian interceptor stays dark')
  assert.equal(shouldEmitPatrolFlashers(true, true, undefined), false, 'driven car without livery stays dark')
  assert.equal(shouldEmitPatrolFlashers(true, false, true), false, 'destroyed patrol car stays dark')
  assert.equal(shouldEmitPatrolFlashers(true, true, true, false), false, 'driven live patrol car with siren off stays dark')
  assert.equal(shouldEmitPatrolFlashers(true, true, true, true), true, 'driven live patrol car with siren on emits flashers')
})

test('police car honk click toggles wail/lights, hold with sirens on enables fast yelp, hold with sirens off honks', () => {
  const s = createPoliceHornSirenState()
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, false])

  // 1. Click honk (< POLICE_HONK_HOLD_S) with sirens off -> enables wailing siren + lights, no horn.
  stepPoliceHornSiren(s, true, true, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, false], 'no premature horn or siren on press')
  stepPoliceHornSiren(s, true, true, 0.08)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, false])
  stepPoliceHornSiren(s, true, false, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [true, false, false], 'click enables wail siren and lights')

  // 2. Hold honk (>= POLICE_HONK_HOLD_S) with sirens on -> enables fast siren (yelp) while held, returns to wail on release.
  stepPoliceHornSiren(s, true, true, 0.016)
  stepPoliceHornSiren(s, true, true, POLICE_HONK_HOLD_S)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [true, true, false], 'hold with sirens on enables fast yelp siren')
  stepPoliceHornSiren(s, true, false, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [true, false, false], 'releasing fast siren returns to wailing')

  // 3. Click honk again (< POLICE_HONK_HOLD_S) -> disables siren and lights.
  stepPoliceHornSiren(s, true, true, 0.016)
  stepPoliceHornSiren(s, true, true, 0.05)
  stepPoliceHornSiren(s, true, false, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, false], 'second click disables siren and lights')

  // 4. Hold honk (>= POLICE_HONK_HOLD_S) with sirens off -> honks while held, stops on release, keeps sirens off.
  stepPoliceHornSiren(s, true, true, 0.016)
  stepPoliceHornSiren(s, true, true, POLICE_HONK_HOLD_S)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, true], 'hold with sirens off makes police car honk')
  stepPoliceHornSiren(s, true, false, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, false], 'releasing honk stops horn')

  // 5. Non-police car passes horn straight through and clears any siren state.
  stepPoliceHornSiren(s, false, true, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, true], 'non-police car honks immediately')
  stepPoliceHornSiren(s, false, false, 0.016)
  assert.deepEqual([s.sirenOn, s.sirenYelp, s.hornOn], [false, false, false])
})

test('a smashed headlamp is dense hairline cracks over visible internals, not a stained-glass mosaic', () => {
  const src = HERO_SHADER
  assert.match(src, /const LAMP_CELLS = vec2f\(11\.0, 4\.4\);/)
  assert.match(src, /let width = 0\.0018 \+ 0\.0015 \* near;/)
  const lamp = src.slice(src.indexOf('if (shattered && !rear) {'), src.indexOf('} else if (shattered) {'))
  assert.ok(lamp.includes('vec3f(0.58, 0.59, 0.61), crack * (1.0 - gone)'), 'crack lines read clearly on smoked lens')
  assert.ok(lamp.includes('(1.0 - gone) * (1.0 - crack)'), 'cracks drop clearcoat gloss')
  assert.ok(lamp.includes('(shards.yw - vec2f(0.5)) * 0.18 * (1.0 - gone)'), 'shards tilt gently')
  assert.doesNotMatch(lamp, /0\.72, 0\.74, 0\.76/)
})

test('a kidney carries its matte slats, backing and surrounding bumper paint, fading to the field just past its box', () => {
  const src = HERO_SHADER
  assert.match(src, /fn rigGroup\(q: vec3f, tags: vec4u\) -> vec2f \{/)
  // The two kidneys blend across their bisector within a texel, so the bridge between them never tears.
  assert.match(src, /let s = smoothstep\(-obj\.crashInfo\.x, obj\.crashInfo\.x, side\);/)
  assert.match(src, /tags\.x == CHROME_METAL \|\| tags\.x == TRIM_MATTE \|\| tags\.x == BODY_PAINT\)\) \{/)
  assert.match(src, /w = 1\.0 - smoothstep\(0\.5 \* texel, 1\.5 \* texel, max\(max\(outside\.x, outside\.y\), outside\.z\)\);/)
  assert.match(src, /else if \(tags\.x == BODY_PAINT\) \{/)
  assert.match(src, /w = 1\.0 - smoothstep\(0\.0, 1\.5 \* texel, max\(max\(outside\.x, outside\.y\), outside\.z\)\);/)
  assert.match(src, /return DeformResult\(mix\(bent\.pos, whole\.pos, rigid\.y\), normalize\(mix\(bent\.norm, whole\.norm, rigid\.y\)\)/)
  // The fade mixes with the sprung-back field move, so a trim vertex leaving the box does not jump by the pop.
  const tail = src.slice(src.indexOf('bent.pos -= (bent.pos - p) * min(seam.y'))
  assert.ok(tail.indexOf('mix(bent.pos, whole.pos, rigid.y)') < tail.indexOf('} else if (tags.w == ${P.HOOD}u'.replace('${P.HOOD}', P.HOOD)), 'the mix follows the spring-back')
})

test('the local rig is made once per mesh and frame, and the doors\' edge moves into the field\'s cells', () => {
  const mesh = frontCar()
  const a = crashRigLocalOf(mesh, [10, 2, 4], 2)
  assert.equal(crashRigLocalOf(mesh, [10, 2, 4], 2), a, 'same mesh, origin and scale: no new array')
  const b = crashRigLocalOf(mesh, [10, 2, 4], 1)
  assert.notEqual(b, a, 'a new scale makes a new local rig')
  assert.equal(crashRigLocalOf(mesh, [10, 2, 4], 1), b)
  assert.equal(crashRigLocalOf(rigMesh(boxRows([0, 0, 0], [9, 9, 9], PAINT, 0, P.COCKPIT)), [0, 0, 0], 1), null)
  // rest = field * scale + origin along the forward axis: the fenders' 128 and the doors' 60 at origin 10, scale 2.
  const h = 24
  assert.deepEqual([...a.slice(h + 6, h + 8)], [59, 25])
  assert.deepEqual([...crashRigLocal(heroCrashRig(frontCar(true)), [10, 2, 4], 2).slice(h + 6, h + 8)], [-25, -59])
})

test('a skin with no rig drawing first after a new impact reuses the last rig, so the grid builds once', () => {
  const rig = new Float32Array(4), builds = []
  let entry
  const draw = (revision, skinRig) => {
    if (!entry || crashGridStale(entry, revision, 0, skinRig)) {
      const rigIn = crashRigInput(skinRig, entry?.rigIn)
      builds.push({ revision, rigged: !!rigIn })
      entry = { revision, settings: 0, rigAsked: !!rigIn, rigIn }
    }
  }
  // First impact: the engine bay draws first, so the very first build is rigless and the exterior builds again.
  draw(1, null); draw(1, rig); draw(1, null); draw(1, rig)
  assert.deepEqual(builds, [{ revision: 1, rigged: false }, { revision: 1, rigged: true }])
  // Every later impact: one build, with the kept rig, whoever draws first.
  draw(2, null); draw(2, rig); draw(3, null); draw(3, rig)
  assert.deepEqual(builds.slice(2), [{ revision: 2, rigged: true }, { revision: 3, rigged: true }])
})

test('lensComponents keeps peer twin rear lenses in the same housing while dropping distant high stop lamps and side markers', () => {
  const pos = [], idx = [], labels = [], normals = []
  const addQuad = (x, y0, y1, z0, z1, nx = -1) => {
    const base = pos.length / 3
    pos.push(x, y0, z0, x, y0, z1, x, y1, z1, x, y1, z0)
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
    labels.push(4, 4)
    const a = (y1 - y0) * (z1 - z0)
    normals.push([nx * a, 0, 0], [nx * a, 0, 0])
  }
  // Outer and inner twin round tail lamps on the left rear (separated in z, same y).
  addQuad(8, 28, 32, 14, 19)
  addQuad(8, 28, 32, 20, 25)
  // High centre stop lamp far forward and higher up.
  addQuad(40, 39, 40, 42, 47)
  // Side marker facing -Z (|nx| ~ 0).
  addQuad(18, 17, 19, 8, 9, 0.01)
  const roles = lensComponents({ positions: new Float32Array(pos), indices: new Uint16Array(idx), labels: new Uint8Array(labels) }, new Uint8Array(labels.length), [182, 49, 96], normals)
  assert.deepEqual([...roles], [HERO_SUBROLES.LAMP.RL, HERO_SUBROLES.LAMP.RL, HERO_SUBROLES.LAMP.RL, HERO_SUBROLES.LAMP.RL, 0, 0, 0, 0])
})

test('repairLook clears heroPartMask and heroPlanes, fast-paths loaded orig.hero, and skips cockpit voxel cabin wear (#929)', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevMatch = globalThis.matchMedia
  const prevAdd = globalThis.addEventListener
  const el = () => ({
    firstChild: { data: '' }, hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {},
    querySelector: () => el(), querySelectorAll: () => Array.from({ length: 12 }, el),
  })
  globalThis.document = { documentElement: el(), head: el(), body: el(), createElement: el, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
  globalThis.window = globalThis
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener = () => {}
  try {
    let loadCalls = 0, forkCalls = 0
    const makeSkin = (id, gen) => ({
      id, generation: gen, skinParent: id,
      heat: { revision: 0, size: [8, 4, 4], deposit() {}, burn() {}, seedBlast() {}, at: () => 0 },
      lampSources: [], bytes: { vertices: 0, indices: 0, atlas: 0, charts: 0, baseline: 0, surfaceMask: 0, total: 0 },
      hasEngineBay: false, pick: () => null, release() {},
    })
    const renderer = {
      async loadSkin(id, gen) { loadCalls++; return makeSkin(id, gen) },
      forkSkin(parent, id, gen) { forkCalls++; return makeSkin(id, gen) },
      releaseSkin() {},
      warmLive() {},
      prepare() { throw new Error('unused') },
      destroy() {},
    }
    const pieces = new Map(), looksCreated = [], refits = []
    const alive = living({
      heroRenderer: async () => renderer,
      send() {}, wake() {},
      piece: (id) => pieces.get(id),
      look(kinds, size) {
        const piece = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 0.25, skin: kinds, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }
        looksCreated.push(piece)
        return piece
      },
      refitLook(piece, kinds, size) {
        refits.push(kinds)
        piece.skin = kinds
        piece.born.size = [...size]
      },
      input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: el, cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose: { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 },
      ground: () => 0,
    })

    const extCells = new Uint16Array(8 * 4 * 4).fill(0x010c)
    const cabCells = new Uint16Array(16 * 8 * 8).fill(0x010c)
    const sha = 'a'.repeat(64)
    const making = {
      name: 'polygon',
      cells: new Int32Array(4 * 2 * 2).fill(12),
      size: [4, 2, 2],
      low: [10, 1, 10],
      controls: 'drive',
      motor: { front: 0, grip: 1, power: 100, top: 200, steer: 0.5, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 200, feet: [] },
      fine: [
        { size: [8, 4, 4], per: 2, low: [0, 0, 0], cells: extCells },
        { size: [16, 8, 8], per: 9, low: [0, 0, 0], cells: cabCells },
      ],
      hero: {
        descriptor: { version: 1, url: `${sha}.hms`, sha256: sha, byteLength: 100 },
        mechanical: undefined,
        subMeshes: [{ slot: 'cockpit', id: 'cockpit', descriptor: { version: 1, url: `${'b'.repeat(64)}.hms`, sha256: 'b'.repeat(64), byteLength: 100 } }],
      },
    }
    const spawnPromise = alive.spawn(making)
    pieces.set(1, { pos: [12, 2, 11], rot: [0, 0, 0, 1], cell: 1, born: { id: 1, cells: 16, low: [10, 1, 10], size: [4, 2, 2], com: [2, 1, 1], faces: new Uint32Array(0) }, destroy() {} })
    const emptyTold = { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [], skinClips: [] }
    alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: 1 }, emptyTold)
    const thing = await spawnPromise
    await new Promise((r) => setTimeout(r, 20))

    assert.equal(looksCreated.length, 1, 'high-res voxel cabin fine[1] is skipped when cockpit sub-mesh exists')
    assert.equal(loadCalls, 2, 'loadHero loads exterior + cockpit sub-mesh once')
    assert.equal(forkCalls, 2)
    const look0 = alive.look(thing)
    assert.equal(look0.parts.length, 1)

    // Detach hood (panelIdx 2 -> bit 1<<3) and apply a cleave plane (cutKind 2).
    const maskWords = new Uint32Array(Math.ceil((4 * 2 * 2) / 32)).fill(0xffffffff)
    maskWords[0] &= ~1 // remove at least one cell so clipFineSkin reports removedCount > 0
    alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0 }, {
      ...emptyTold,
      skinClips: [
        { parentId: 1, childId: 1, cutKind: 5, params: [2, 1, 0], off: [10, 1, 10], size: [4, 2, 2], mask: maskWords },
        { parentId: 1, childId: 1, cutKind: 2, params: [11, 1, 10, 1, 0, 0, 0], off: [10, 1, 10], size: [4, 2, 2], mask: maskWords },
      ],
    })
    const heroPiece = looksCreated[0]
    assert.ok(heroPiece?.hero, 'primary piece has hero binding')
    assert.equal(heroPiece.hero.planes?.length, 1, 'cleave plane recorded before repair')
    assert.equal((heroPiece.hero.partMask & (1 << 3)) === 0, true, 'hood part bit cleared before repair')
    // Verify repairLook restores partMask, planes, and skin via synchronous fork without re-calling loadSkin.
    const loadsBeforeRepair = loadCalls
    const forksBeforeRepair = forkCalls
    heroPiece.opening = { face: [8, 2, 2], axis: 0, sign: 1, large: true, cabin: new Float64Array(6), removed: new Set(), walls: new Uint32Array(0) }
    alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, repaired: thing.id }, emptyTold)
    assert.equal(loadCalls, loadsBeforeRepair, 'repairLook fast-paths already-loaded orig.hero without re-fetching')
    assert.equal(forkCalls, forksBeforeRepair + 2, 'repairLook synchronously forks fresh exterior + cockpit skins')
    assert.equal(alive.heroStatus(thing).status, 'ready')
    assert.equal(refits.length, 0, 'coarse mesh car never runs 2.5 cm voxel refitLook on damage or repair (#1141)')
    assert.equal(heroPiece.hero.live, undefined, 'repairLook clears carved coarse occupancy')
    assert.equal(heroPiece.hero.partMask, undefined, 'repairLook clears heroPartMask on the primary hero binding')
    assert.equal(heroPiece.hero.planes?.length ?? 0, 0, 'repairLook clears heroPlanes on the primary hero binding')
    assert.equal(heroPiece.opening, undefined, 'repairLook clears the torn engine opening, so the next hit cuts a new one (#1296)')
    alive.forget()
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.matchMedia = prevMatch
    globalThis.addEventListener = prevAdd
  }
})

test('hero-r8uint baseline texture & occupancy are shared across sub-meshes, warmReady precompiles cap/mirrored/detailAtlas, and crash-field budgets 1 car/frame with texture reuse (#929)', async () => {
  const prevGpuDefs = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
    GPUColorWrite: globalThis.GPUColorWrite,
  }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  try {
    const texCreated = []
    const texWrites = []
    const texDestroyed = []
    const precompiledLabels = []
    let inFlightAsync = 0
    let maxInFlightAsync = 0
    let bindGroupCreates = 0
    let viewCreates = 0
    const mockDevice = {
      limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
      lost: new Promise(() => {}),
      pushErrorScope() {},
      popErrorScope: async () => null,
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createSampler: () => ({}),
      createBindGroup: () => { bindGroupCreates++; return {} },
      createBuffer: ({ size }) => ({ size, destroy() {} }),
      createTexture: (desc) => {
        const tex = { label: desc.label, size: desc.size, format: desc.format, destroyed: false, createView: () => { viewCreates++; return {} }, destroy() { tex.destroyed = true; texDestroyed.push(tex) } }
        texCreated.push(tex)
        return tex
      },
      createRenderPipeline: (desc) => ({ label: desc.label }),
      createRenderPipelineAsync: async (desc) => {
        inFlightAsync++
        if (inFlightAsync > maxInFlightAsync) maxInFlightAsync = inFlightAsync
        await Promise.resolve()
        inFlightAsync--
        precompiledLabels.push(desc.label)
        return { label: desc.label }
      },
      queue: {
        writeBuffer() {},
        writeTexture(dst) { texWrites.push(dst.texture) },
        onSubmittedWorkDone: () => Promise.resolve(),
      },
    }

    const hmsA = packHeroMesh(mesh)
    const shaA = createHash('sha256').update(hmsA).digest('hex')
    const hmsB = packHeroMesh({ ...mesh, tags: Uint8Array.of(6, 0, 5, 10, 6, 0, 5, 10, 6, 0, 5, 10) })
    const shaB = createHash('sha256').update(hmsB).digest('hex')
    const hmsC = packHeroMesh({ ...mesh, tags: Uint8Array.of(6, 0, 5, 0, 6, 0, 5, 0, 6, 0, 5, 0), ranges: Uint32Array.of(0, 3, 6, 5) })
    const shaC = createHash('sha256').update(hmsC).digest('hex')
    const payloads = new Map([[`/a.hms`, hmsA.buffer.slice(hmsA.byteOffset, hmsA.byteOffset + hmsA.byteLength)], [`/b.hms`, hmsB.buffer.slice(hmsB.byteOffset, hmsB.byteOffset + hmsB.byteLength)], [`/c.hms`, hmsC.buffer.slice(hmsC.byteOffset, hmsC.byteOffset + hmsC.byteLength)]])
    const mockFetch = async (url) => {
      const buf = payloads.get(url)
      if (!buf) return new Response(null, { status: 404 })
      return { ok: true, status: 200, arrayBuffer: async () => buf.slice(0) }
    }

    const size = [4, 4, 4]
    const kinds = new Uint16Array(64).fill(0x010c)
    const baseline = { size, kinds }
    assert.equal(heroBaselineOccupancy(baseline), heroBaselineOccupancy({ size, kinds }), 'occupancy array is cached per baseline.kinds')

    const renderer = await createHeroRenderer(mockDevice, mockFetch, 'rgba16float')
    const [extSkin, subSkin, lod1Skin] = await Promise.all([
      renderer.loadSkin('car:ext', 1, { descriptor: { version: 1, url: '/a.hms', sha256: shaA, byteLength: hmsA.byteLength }, baseline }),
      renderer.loadSkin('car:sub', 1, { descriptor: { version: 1, url: '/b.hms', sha256: shaB, byteLength: hmsB.byteLength }, baseline }),
      renderer.loadSkin('car:lod1', 1, { descriptor: { version: 1, url: '/c.hms', sha256: shaC, byteLength: hmsC.byteLength }, baseline }),
    ])

    // #958: each mesh's crash rig is found as it is prepared, in a paced slice, not in the frame of its first crash.
    const rigsAfterLoad = heroCrashRigsFound()
    assert.ok(rigsAfterLoad >= 3, `a loaded skin's crash rig is found while it loads (${rigsAfterLoad} found for 3 meshes)`)

    // Verify warmReady precompiled detailAtlas=true, mirrored=true, and cap=true variants sequentially (never 24 in parallel).
    assert.equal(maxInFlightAsync, 1, `warmReady compiles pipelines sequentially (maxInFlight=${maxInFlightAsync}, expected 1)`)
    assert.ok(precompiledLabels.some((l) => l.includes('/false/false/beauty/true/0/true')), 'warmReady precompiles detailAtlas=true')
    assert.ok(precompiledLabels.some((l) => l.includes('/true/false/beauty/true/0/false')), 'warmReady precompiles mirrored=true')
    assert.ok(precompiledLabels.some((l) => l.includes('/false/true/beauty/true/0/false')), 'warmReady precompiles cap=true')

    const baselineTextures = texCreated.filter((t) => t.label === 'hero-r8uint' && t.size[0] === 4)
    assert.equal(baselineTextures.length, 0, 'coarse-core mesh cars allocate zero GPU 3D baseline textures (#1141)')
    assert.equal(heroBaselineTextureCount(mockDevice), 0)
    assert.equal(extSkin.bytes.baseline, 0, 'archetype baseline GPU bytes must be 0')
    extSkin.release()
    subSkin.release()
    lod1Skin.release()
    assert.equal(heroBaselineTextureCount(mockDevice), 0)

    // Crash-field rebuild budget (1 car/frame, prioritizing nearest to view.eye) + texture reuse on matching dims.
    const skinNear = await renderer.loadSkin('near', 1, { descriptor: { version: 1, url: '/a.hms', sha256: shaA, byteLength: hmsA.byteLength }, baseline })
    const skinFar = await renderer.loadSkin('far', 1, { descriptor: { version: 1, url: '/b.hms', sha256: shaB, byteLength: hmsB.byteLength }, baseline })
    const rigsBeforeFrames = heroCrashRigsFound()
    const tracker = new VehicleDeformation()
    const bodyNear = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: [40, 20, 20] }, front: 0 }
    const bodyFar = { pos: [100, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: [40, 20, 20] }, front: 0 }
    const cabinBox = { min: [12, 6, 4], max: [26, 16, 16] }
    const deformNear = tracker.recordImpact(1, bodyNear, [39, 10, 10], [1, 0, 0], 120, 4000, cabinBox)
    const deformFar = tracker.recordImpact(2, bodyFar, [139, 10, 10], [1, 0, 0], 120, 4000, cabinBox)
    const dummy = {}
    const view = {
      vp: new Float32Array(16), eye: [0, 0, 0], sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1],
      ambient: [0.2, 0.2, 0.2, 1], tubeAnchor: [0, 0, 0], tubeLights: dummy, knobs: dummy,
    }
    const target = { width: 64, height: 64, format: 'rgba16float' }
    const temporal = { ndcJitter: [0, 0], writeVelocity: false, main: true }
    const matAt = (x) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]

    // Frame 1: far car is first in list, near car is second -> near car gets the 1-car budget first!
    const f1 = renderer.prepare(view, target, temporal, [
      { skin: skinFar, worldMat: matAt(100), deform: deformFar },
      { skin: skinNear, worldMat: matAt(2), deform: deformNear },
    ])
    f1.discard()
    const crashTexAfterF1 = texCreated.filter((t) => t.label === 'hero-crash-field')
    assert.equal(crashTexAfterF1.length, 1, 'Frame 1 builds at most 1 crash-field texture')

    // Frame 2: second dirty car builds on the next frame.
    const f2 = renderer.prepare(view, target, temporal, [
      { skin: skinFar, worldMat: matAt(100), deform: deformFar },
      { skin: skinNear, worldMat: matAt(2), deform: deformNear },
    ])
    f2.discard()
    assert.equal(heroCrashRigsFound(), rigsBeforeFrames, 'and a crash frame finds none (the dented cars build their fields from rigs found ahead)')
    const crashTexAfterF2 = texCreated.filter((t) => t.label === 'hero-crash-field')
    assert.equal(crashTexAfterF2.length, 2, 'Frame 2 builds the remaining dirty car crash-field texture')

    // Frame 3 on: dent near car again (revision++): its field is built again within CRASH_FIELD_GAP frames of its last
    // (#958), and must reuse existing 3D texture via writeTexture, not allocate a 3rd!
    const writesBeforeDent2 = texWrites.filter((t) => t === crashTexAfterF1[0]).length
    tracker.recordImpact(1, bodyNear, [38, 10, 10], [1, 0, 0], 130, 4200, cabinBox)
    for (let f = 0; f < CRASH_FIELD_GAP; f++) {
      renderer.prepare(view, target, temporal, [
        { skin: skinFar, worldMat: matAt(100), deform: deformFar },
        { skin: skinNear, worldMat: matAt(2), deform: deformNear },
      ]).discard()
    }
    assert.equal(texCreated.filter((t) => t.label === 'hero-crash-field').length, 2, 'subsequent dent reuses existing rgba16float crash-field texture')
    assert.equal(texWrites.filter((t) => t === crashTexAfterF1[0]).length, writesBeforeDent2 + 1, 'reused texture updated via queue.writeTexture')
    assert.equal(crashTexAfterF1[0].destroyed, false)

    // Frames 4 & 5: steady-state prepare() must create 0 new bind groups and 0 new texture views per frame.
    const f4 = renderer.prepare(view, target, temporal, [
      { skin: skinFar, worldMat: matAt(100), deform: deformFar },
      { skin: skinNear, worldMat: matAt(2), deform: deformNear },
    ])
    f4.discard()
    const bgBeforeSteady = bindGroupCreates
    const viewsBeforeSteady = viewCreates
    const f5 = renderer.prepare(view, target, temporal, [
      { skin: skinFar, worldMat: matAt(100), deform: deformFar },
      { skin: skinNear, worldMat: matAt(2), deform: deformNear },
    ])
    f5.discard()
    assert.equal(bindGroupCreates - bgBeforeSteady, 0, 'steady-state hero prepare() allocates 0 new bind groups')
    assert.equal(viewCreates - viewsBeforeSteady, 0, 'steady-state hero prepare() allocates 0 new texture views')

    // #1296: after a reframe the old grid is in the old coordinates. A car whose rebuild waits for the one-car budget is
    // drawn in its rest pose, as the CPU reads it, never bent by the old grid.
    const stride = Math.ceil(HERO_INSTANCE_BYTES / mockDevice.limits.minUniformBufferOffsetAlignment) * mockDevice.limits.minUniformBufferOffsetAlignment / 4
    let crashFlags = []
    let uniform
    mockDevice.queue.writeBuffer = (_buffer, _offset, data, _from, count) => {
      if (count === stride) uniform = data.slice(0, stride)
      if (count === stride * 2) crashFlags = [data[81], data[stride + 81]]
    }
    renderer.prepare(view, target, temporal, [{
      skin: skinFar, worldMat: matAt(100), glassCrack: NaN, heatGain: Infinity, crackCenter: [NaN, 5, Infinity, 1],
      surface: { heat: .5, speedKmh: 120, grime: -2 }, rain: NaN,
    }]).discard()
    assert.deepEqual([...uniform.slice(57,59)], [0,1])
    assert.deepEqual([...uniform.slice(68,72)], [0,5,0,1])
    assert.deepEqual([...uniform.slice(212,216)], [.5,1,0,0])
    const frameFlags = () => {
      renderer.prepare(view, target, temporal, [
        { skin: skinFar, worldMat: matAt(100), deform: deformFar },
        { skin: skinNear, worldMat: matAt(2), deform: deformNear },
      ]).discard()
      return crashFlags
    }
    assert.deepEqual(frameFlags(), [1, 1], 'both dented cars draw their crash grid before the reframe')
    tracker.reframeVehicle(1, 1, [1, 0, 0])
    tracker.reframeVehicle(2, 1, [1, 0, 0])
    assert.deepEqual(frameFlags(), [0, 1], 'the far car, its rebuild deferred, draws rest pose; the near car has its new grid')
    assert.deepEqual(frameFlags(), [1, 1], 'the far car draws its new grid the next frame')

    renderer.destroy()
  } finally {
    globalThis.GPUShaderStage = prevGpuDefs.GPUShaderStage
    globalThis.GPUBufferUsage = prevGpuDefs.GPUBufferUsage
    globalThis.GPUTextureUsage = prevGpuDefs.GPUTextureUsage
    globalThis.GPUColorWrite = prevGpuDefs.GPUColorWrite
  }
})

test('far cars on their coarse skin cost one draw a pass each and keep every range\'s chart (#957)', async () => {
  // A street of far cars on the coarse skin (`opaqueGlass`: no cabin, panes drawn dark in the opaque pass) was drawn
  // one call per range per pass: a real far skin has 15 to 30 ranges, so ten cars made about 300 calls a frame (#957).
  const prevGpuDefs = { GPUShaderStage: globalThis.GPUShaderStage, GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage, GPUColorWrite: globalThis.GPUColorWrite }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  try {
    const written = new Map(), syncPipelines = [], warmed = []
    const mockDevice = {
      limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
      lost: new Promise(() => {}),
      pushErrorScope() {}, popErrorScope: async () => null,
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}), createBindGroup: () => ({}),
      createBuffer: ({ size, label }) => ({ size, label, destroy() {} }),
      createTexture: (desc) => ({ ...desc, createView: () => ({}), destroy() {} }),
      createRenderPipeline: (desc) => { syncPipelines.push(desc.label); return { label: desc.label } },
      createRenderPipelineAsync: async (desc) => { warmed.push(desc.label); return { label: desc.label } },
      queue: {
        writeBuffer(buffer, offset, data) { written.set(buffer, new Float32Array(data.buffer ?? data, data.byteOffset ?? 0, (data.byteLength ?? data.length) / 4).slice()) },
        writeTexture() {}, onSubmittedWorkDone: () => Promise.resolve(),
      },
    }
    // Eight ranges, one triangle each, on six layers (glass among them); each (layer, subrole) has its own chart.
    const layers = [0, 0, 2, 1, 3, 4, 5, 6]
    const vertices = [], tags = [], ranges = [], indices = []
    layers.forEach((layer, r) => {
      ranges.push(indices.length, 3, layer, 0)
      for (let k = 0; k < 3; k++) {
        indices.push(vertices.length / 8)
        vertices.push(r * 2 + (k === 1), k === 2 ? 1 : 0, 0, 0, 0, -1, k === 1 ? .1 : 0, k === 2 ? .1 : 0)
        tags.push(layer, 0, 0, 0)
      }
    })
    const coarse = packHeroMesh({ vertices: Float32Array.from(vertices), tags: Uint8Array.from(tags), ranges: Uint32Array.from(ranges),
      indices: Uint16Array.from(indices), atlas: new Uint8Array(128 * 128 * 4) })
    const charts = [...new Set(layers)].map((layer) => [layer, 0, layer * .1, .05, .08, .9])
    const sha = createHash('sha256').update(coarse).digest('hex')
    const payload = coarse.buffer.slice(coarse.byteOffset, coarse.byteOffset + coarse.byteLength)
    const renderer = await createHeroRenderer(mockDevice, async () => ({ ok: true, status: 200, arrayBuffer: async () => payload.slice(0) }), 'rgba16float')
    const baseline = { size: [4, 4, 4], kinds: new Uint16Array(64).fill(0x010c) }
    const parent = await renderer.loadSkin('model:lod1', 1, { descriptor: { version: 1, url: '/lod1.hms', sha256: sha, byteLength: coarse.byteLength }, baseline, charts })
    const CARS = 10
    const instances = Array.from({ length: CARS }, (_, i) => ({ skin: renderer.forkSkin(parent, `street:${i}`, 1), opaqueGlass: true,
      worldMat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 40 * i, 0, 300, 1] }))
    const view = { vp: new Float32Array(16), eye: [0, 0, 0], sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1],
      ambient: [.2, .2, .2, 1], tubeAnchor: [0, 0, 0], tubeLights: {}, knobs: {}, lighting: { globals: {}, sunMap: {}, localLights: {} } }
    const frame = renderer.prepare(view, { width: 64, height: 64, format: 'rgba16float' }, { ndcJitter: [0, 0], writeVelocity: true, main: true }, instances)
    const passOf = () => {
      const p = { draws: 0, chartBuffers: [], setPipeline(pipeline) { p.pipeline = pipeline.label }, setBindGroup() {}, setIndexBuffer() {}, setScissorRect() {},
        setVertexBuffer(slot, buffer) { if (slot === 1) p.chartBuffers.push(buffer) },
        drawIndexed() { p.draws++ }, draw() { p.draws++ } }
      return p
    }
    const opaque = passOf(), glass = passOf(), aux = passOf()
    frame.recordOpaque(opaque)
    frame.recordGlass(glass, new Set(instances.map((x) => x.skin)), 1)
    frame.recordAux(aux)
    frame.discard()
    const perCar = (opaque.draws + glass.draws + aux.draws) / CARS
    assert.ok(perCar <= 2, `a far car costs at most two draws a frame (opaque and TAA's surface pass); it took ${perCar} (opaque ${opaque.draws}, glass ${glass.draws}, aux ${aux.draws})`)
    assert.equal(glass.draws, 0, 'a coarse skin draws no see-through glass')
    assert.equal(frame.drawn.triangles, 2 * CARS * layers.length, 'every triangle of every far car is still drawn in both passes')
    assert.equal(frame.drawn.calls, opaque.draws + glass.draws + aux.draws, 'the census counts the calls made')
    // The one call reads each vertex's own chart: every range keeps the rectangle its own draw had.
    const perVertex = written.get(opaque.chartBuffers[0])
    assert.ok(perVertex && perVertex.length >= vertices.length / 8 * 4, 'the far skin binds one chart a vertex')
    layers.forEach((layer, r) => {
      for (let k = 0; k < 3; k++) {
        const v = r * 3 + k
        assert.deepEqual([...perVertex.subarray(v * 4, v * 4 + 4)].map((x) => Math.round(x * 100) / 100), [layer * .1, .05, .08, .9].map((x) => Math.round(x * 100) / 100), `range ${r} keeps its chart`)
      }
    })
    // Rule 11: the merged pipelines were compiled ahead, never on the frame that first needs them.
    assert.deepEqual(syncPipelines.filter((l) => l.endsWith('/merged')), [], `no merged pipeline is compiled on the frame (warmed: ${warmed.filter((l) => l.endsWith('/merged')).join(', ')})`)
    renderer.destroy()
  } finally {
    Object.assign(globalThis, prevGpuDefs)
  }
})

test('see-through glass blends in the pass that drew the scene: no copy, a multiply then an add a range (#1155)', async () => {
  // Near cars' panes read a full-screen copy of the scene in two passes of their own (`hero-glass`, #957). They now
  // draw at the tail of the overlay pass: each pane range a multiply by its per-channel transmittance (the solar tint)
  // then an add of its reflection, src0 + src1 * dst in two hardware blends, with TAA's velocity target beside them.
  const prevGpuDefs = { GPUShaderStage: globalThis.GPUShaderStage, GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage, GPUColorWrite: globalThis.GPUColorWrite }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  try {
    const descs = new Map(), sceneBindings = []
    const mockDevice = {
      limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
      lost: new Promise(() => {}),
      pushErrorScope() {}, popErrorScope: async () => null,
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}),
      createBindGroup: (d) => { if (d.entries.map((e) => e.binding).join() === '0,1,2,3') sceneBindings.push(d); return {} },
      createBuffer: ({ size, label }) => ({ size, label, destroy() {} }),
      createTexture: (desc) => ({ ...desc, createView: () => ({ label: desc.label }), destroy() {} }),
      createRenderPipeline: (desc) => { descs.set(desc.label, desc); return { label: desc.label } },
      createRenderPipelineAsync: async (desc) => { descs.set(desc.label, desc); return { label: desc.label } },
      queue: { writeBuffer() {}, writeTexture() {}, onSubmittedWorkDone: () => Promise.resolve() },
    }
    // Four ranges, one triangle each: body, glass, trim, glass.
    const layers = [0, 1, 2, 1]
    const vertices = [], tags = [], ranges = [], indices = []
    layers.forEach((layer, r) => {
      ranges.push(indices.length, 3, layer, 0)
      for (let k = 0; k < 3; k++) {
        indices.push(vertices.length / 8)
        vertices.push(r * 2 + (k === 1), k === 2 ? 1 : 0, 0, 0, 0, -1, k === 1 ? .1 : 0, k === 2 ? .1 : 0)
        tags.push(layer, 0, 0, 0)
      }
    })
    const packed = packHeroMesh({ vertices: Float32Array.from(vertices), tags: Uint8Array.from(tags), ranges: Uint32Array.from(ranges),
      indices: Uint16Array.from(indices), atlas: new Uint8Array(128 * 128 * 4) })
    const charts = [...new Set(layers)].map((layer) => [layer, 0, layer * .1, .05, .08, .9])
    const sha = createHash('sha256').update(packed).digest('hex')
    const payload = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength)
    const renderer = await createHeroRenderer(mockDevice, async () => ({ ok: true, status: 200, arrayBuffer: async () => payload.slice(0) }), 'rgba16float')
    const baseline = { size: [4, 4, 4], kinds: new Uint16Array(64).fill(0x010c) }
    const parent = await renderer.loadSkin('model:near', 1, { descriptor: { version: 1, url: '/near.hms', sha256: sha, byteLength: packed.byteLength }, baseline, charts })
    const instances = [0, 1].map((i) => ({ skin: renderer.forkSkin(parent, `near:${i}`, 1), worldMat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 6 * i, 0, 20, 1] }))
    const view = { vp: new Float32Array(16), eye: [0, 0, 0], sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1],
      ambient: [.2, .2, .2, 1], tubeAnchor: [0, 0, 0], tubeLights: {}, knobs: {}, lighting: { globals: {}, sunMap: {}, localLights: {} } }
    const frame = renderer.prepare(view, { width: 64, height: 64, format: 'rgba16float' }, { ndcJitter: [0, 0], writeVelocity: true, main: true }, instances)
    const passOf = () => {
      const p = { pipelines: [], setPipeline(pipeline) { p.current = pipeline.label }, setBindGroup() {}, setIndexBuffer() {}, setVertexBuffer() {},
        setScissorRect() {}, drawIndexed() { p.pipelines.push(p.current) }, draw() { p.pipelines.push(p.current) } }
      return p
    }
    const opaque = passOf(), glass = passOf()
    frame.recordOpaque(opaque)
    const skins = new Set(instances.map((x) => x.skin))
    assert.doesNotThrow(() => { frame.recordGlass(glass, skins, 1); frame.recordGlass(glass, skins, 2) }, 'glass needs no copy of the scene behind it')
    frame.discard()
    const panes = instances.length * layers.filter((l) => l === 1).length
    assert.equal(glass.pipelines.length, 2 * 2 * panes, `each pane range draws twice on each side (${glass.pipelines.join(', ')})`)
    for (let i = 0; i < glass.pipelines.length; i += 2) {
      assert.ok(glass.pipelines[i].endsWith('/glass1') && glass.pipelines[i + 1].endsWith('/glass2'), `the multiply comes first, the add right after (${glass.pipelines[i]}, ${glass.pipelines[i + 1]})`)
    }
    const half = glass.pipelines.length / 2
    assert.ok(glass.pipelines.slice(0, half).every((l) => l.includes('/solid/front/')) && glass.pipelines.slice(half).every((l) => l.includes('/solid/back/')),
      'side 1 draws the far panes (front faces culled), side 2 the near ones')
    assert.ok(opaque.pipelines.every((l) => !/\/glass\d$/.test(l)), 'the opaque draws stay unblended')
    const multiply = descs.get(glass.pipelines[0]), add = descs.get(glass.pipelines[1])
    assert.deepEqual(multiply.fragment.targets[0].blend, GLASS_BLEND[1], 'stage 1 multiplies the target by the pane\'s transmittance')
    assert.deepEqual(GLASS_BLEND[1].color, { srcFactor: 'zero', dstFactor: 'src', operation: 'add' })
    assert.deepEqual(add.fragment.targets[0].blend, GLASS_BLEND[2], 'stage 2 adds the reflection')
    assert.deepEqual(GLASS_BLEND[2].color, { srcFactor: 'one', dstFactor: 'one', operation: 'add' })
    assert.equal(multiply.fragment.constants.GLASS_STAGE, 1); assert.equal(add.fragment.constants.GLASS_STAGE, 2)
    assert.equal(multiply.fragment.targets.length, 2, 'the velocity target rides beside the colour (why not dual-source blending)')
    assert.equal(multiply.fragment.targets[1].writeMask, 0, 'the multiply leaves motion alone')
    assert.ok(add.fragment.targets[1].writeMask === undefined, 'the add writes the pane\'s motion')
    assert.ok(!multiply.depthStencil.depthWriteEnabled && multiply.depthStencil.depthCompare === 'greater', 'the multiply only tests depth')
    assert.ok(add.depthStencil.depthWriteEnabled && add.depthStencil.depthCompare === 'greater', 'the add passes where the multiply did, never where it failed, and lays the pane\'s depth')
    assert.ok(!/opaqueScene|textureLoad\(opaqueScene/.test(HERO_SHADER) && sceneBindings.length === 0, 'the shader reads no scene texture and no bind group carries one')
    renderer.destroy()
  } finally {
    Object.assign(globalThis, prevGpuDefs)
  }
})

test('pieces bentMeshStale skips bent.mesh rebuilds when piece.hero is active (#929)', () => {
  const hero = { skin: {}, original: {}, front: 0, planes: [] }
  const d1 = { revision: 1, impactCount: 1 }
  const d2 = { revision: 2, impactCount: 2 }
  assert.equal(bentMeshStale({ hero, nose: undefined, state: undefined, revision: undefined }, hero, d1, undefined), false, 'active hero ignores initial dent state transition')
  assert.equal(bentMeshStale({ hero, nose: undefined, state: d1, revision: 1 }, hero, d2, undefined), false, 'active hero ignores subsequent dent revision increments')
  assert.equal(bentMeshStale({ hero, nose: undefined, state: d1, revision: 1 }, undefined, d1, undefined), true, 'switching to voxel fallback rebuilds bent.mesh')
  assert.equal(bentMeshStale({ hero: undefined, nose: undefined, state: d1, revision: 1 }, undefined, d1, undefined), false)
  assert.equal(bentMeshStale({ hero: undefined, nose: undefined, state: d1, revision: 1 }, undefined, d2, undefined), true, 'voxel fallback rebuilds on revision change')
})

test('wasmOutsideAir matches JS BFS, stripWindowGlass fast-path returns exact dirty bbox, and createHeroFaceCoverer + pieces share hero buffers', async () => {
  const size = [12, 10, 8]
  const [w, h, d] = size
  const kinds = new Uint16Array(w * h * d)
  // Build a sealed hollow box (x=2..9, y=2..7, z=2..5) with a front glass windshield at x=9.
  const glassCoords = []
  for (let y = 2; y <= 7; y++) {
    for (let z = 2; z <= 5; z++) {
      for (let x = 2; x <= 9; x++) {
        const shell = x === 2 || x === 9 || y === 2 || y === 7 || z === 2 || z === 5
        if (!shell) continue
        const isGlass = x === 9 && y >= 4 && y <= 6 && z >= 3 && z <= 4
        kinds[(y * d + z) * w + x] = isGlass ? 11 : 12
        if (isGlass) glassCoords.push(x, y, z)
      }
    }
  }
  const wasmMask = wasmOutsideAir(kinds, size)
  const jsMask = outsideAirJs(kinds, size)
  assert.ok(wasmMask !== null, 'wasmOutsideAir runs on core.wasm')
  assert.deepEqual(wasmMask, jsMask, 'wasmOutsideAir matches JS BFS bit-for-bit')
  assert.equal(outsideAir(kinds, size)[(4 * d + 3) * w + 5], 0, 'sealed interior pocket is not outside air')
  assert.equal(outsideAir(kinds, size)[0], 1, 'box corner is outside air')

  const slowStrip = stripWindowGlass(kinds, size, 2, 0, 0)
  const fastStrip = stripWindowGlass(kinds, size, 2, 0, 0, undefined, { outside: wasmMask, glass: Int16Array.from(glassCoords) })
  assert.equal(fastStrip.removedCount, slowStrip.removedCount, 'fast stripWindowGlass removes exact same count')
  assert.ok(fastStrip.removedCount > 0, 'front windshield glass removed')
  assert.deepEqual(fastStrip.kinds, slowStrip.kinds, 'fast stripWindowGlass output matches full scan')
  assert.ok(fastStrip.dirty, 'stripWindowGlass returns dirty bbox')
  assert.deepEqual(fastStrip.dirty.low, [9, 4, 3])
  assert.deepEqual(fastStrip.dirty.size, [1, 3, 2])

  // Verify createHeroFaceCoverer parity with heroFaceCovered and O(1) allCovered fast paths.
  const piece = {
    born: { faces: Uint32Array.of(2 | (2 << 10) | (2 << 20), 1 | (12 << 16)), low: [0, 0, 0], size, com: [0, 0, 0] },
    hero: {
      skin: {},
      front: 0,
      planes: [],
      original: { kinds, size, exteriorAir: wasmMask, cabinSill: 5, mechanical: () => false },
    },
  }
  const coverer = createHeroFaceCoverer(piece)
  assert.equal(coverer.allCovered, false)
  for (let axis = 0; axis < 3; axis++) {
    for (let side = 0; side < 2; side++) {
      for (const mat of [11, 12]) {
        assert.equal(
          coverer.covered(2, 2, 2, axis, side, mat),
          heroFaceCovered(piece, 2, 2, 2, axis, side, mat),
          `createHeroFaceCoverer matches heroFaceCovered (axis=${axis}, side=${side}, mat=${mat})`,
        )
      }
    }
  }
  const ejectedPiece = { ...piece, hero: { ...piece.hero, ejected: true, partMask: 1 } }
  assert.equal(createHeroFaceCoverer(ejectedPiece).allCovered, true, 'ejected panel takes O(1) allCovered fast path')

  // Verify pieces() shares intact hero-filtered GPU buffers across cars of the same model and budgets uploads to 1/frame.
  const prevGpuDefs = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
  }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  try {
    let faceBufCreates = 0
    const mockDev = {
      limits: { minUniformBufferOffsetAlignment: 256 },
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createSampler: () => ({}),
      createBindGroup: () => ({}),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createBuffer: (desc) => {
        if (desc.label === 'piece faces') faceBufCreates++
        return { size: desc.size, destroy() {} }
      },
      createRenderPipeline: () => ({}),
      createRenderPipelineAsync: async () => ({}),
      queue: { writeBuffer() {}, writeTexture() {}, onSubmittedWorkDone: () => Promise.resolve() },
    }
    const mockMarch = { looks: {}, globals: {}, sun: { all: {} }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} }, panes: () => ({}) }
    const ps = await createPieces(mockDev, 'rgba16float', mockMarch)
    const sharedFaces = Uint32Array.of(2 | (2 << 10) | (2 << 20), 1 | (12 << 16))
    const bornA = { faces: sharedFaces, low: [0, 0, 0], size, com: [0, 0, 0] }
    const p1 = ps.add(bornA, true)
    const p2 = ps.add(bornA, true)
    p1.pos = [10, 5, 0]; p2.pos = [12, 5, 0]
    p1.hero = { skin: { release() {} }, front: 0, planes: [], original: { kinds, size, exteriorAir: wasmMask, cabinSill: 5, mechanical: () => false } }
    p2.hero = { skin: { release() {} }, front: 0, planes: [], original: { kinds, size, exteriorAir: wasmMask, cabinSill: 5, mechanical: () => false } }
    const to = { size: [640, 360], format: 'rgba16float' }
    const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    const beforeHeroPrep = faceBufCreates
    // A hero piece's faces are sorted a slice a frame from the frame after it is first drawn (#958).
    ps.prepare(to, cam, [0, 1, 0])
    ps.prepare(to, cam, [0, 1, 0])
    assert.equal(faceBufCreates - beforeHeroPrep, 1, 'two intact hero cars of the same model share 1 hero-filtered GPU buffer')

    // Two tiny dirty non-hero cars take one turn each after the first frame discovers the work.
    const bornB = { faces: Uint32Array.of(2 | (2 << 10) | (2 << 20), 1 | (12 << 16)), low: [0, 0, 0], size, com: [0, 0, 0] }
    const bornC = { faces: Uint32Array.of(3 | (2 << 10) | (2 << 20), 1 | (12 << 16)), low: [0, 0, 0], size, com: [0, 0, 0] }
    const d1 = ps.add(bornB, true)
    const d2 = ps.add(bornC, true)
    d1.pos = [14, 5, 0]; d2.pos = [16, 5, 0]
    d1.deform = { impactCount: 1, revision: 1, impacts: Float32Array.from([2, 2, 2, 1, 0, 0, 80, 6000]), front: 0, health: 1, hoodDamage: 0, glassCrack: new Float64Array(4), cornerDamage: new Float32Array(4), scuff: 0, cabin: new Float64Array(6), fineSize: new Float64Array(size), per: 1 }
    d2.deform = { impactCount: 1, revision: 1, impacts: Float32Array.from([3, 2, 2, 1, 0, 0, 80, 6000]), front: 0, health: 1, hoodDamage: 0, glassCrack: new Float64Array(4), cornerDamage: new Float32Array(4), scuff: 0, cabin: new Float64Array(6), fineSize: new Float64Array(size), per: 1 }
    const beforeDirtyPrep = faceBufCreates
    ps.prepare(to, cam, [0, 1, 0])
    assert.equal(faceBufCreates - beforeDirtyPrep, 0, 'the first frame queues the rebuild')
    ps.prepare(to, cam, [0, 1, 0])
    assert.equal(faceBufCreates - beforeDirtyPrep, 1, 'one dirty bent piece uploads on the second frame')
    ps.prepare(to, cam, [0, 1, 0])
    assert.equal(faceBufCreates - beforeDirtyPrep, 2, 'the other piece uploads on the third frame')
    p1.destroy(); p2.destroy(); d1.destroy(); d2.destroy()
  } finally {
    globalThis.GPUShaderStage = prevGpuDefs.GPUShaderStage
    globalThis.GPUBufferUsage = prevGpuDefs.GPUBufferUsage
    globalThis.GPUTextureUsage = prevGpuDefs.GPUTextureUsage
  }
})

test('garages standing keeps 56-cell cars clear of rear tool chests and summon spawns high before wheel-rest place (#929)', async () => {
  const bay70 = {
    site: { id: 'test', name: 'Test', street: 'St', x: 100, z: 200, nx: -1, nz: 0, widthM: 6 },
    fit: { widthM: 5.4, heightM: 3.6, depthM: 7.0, floorYCells: 400, doorX: 100, doorZ: 200, doorLocalX: 2.7, nx: -1, nz: 0, compact: false },
    door: { left: 6, right: 48, high: 31 },
    lane: 27,
    box: [1000, 396, 1970, 1075, 437, 2030],
  }
  const s70 = garageStanding(bay70, 28)
  const lz70 = s70.x - 1000
  assert.ok(lz70 + 28 < 70 - 7, `56-cell car rear (${lz70 + 28}) stays clear of tool chests at D - 7 (${70 - 7}) in 7m bay`)
  assert.ok(lz70 - 28 >= 2, `56-cell car front (${lz70 - 28}) stays inside bay door`)
  assert.ok(inBay(bay70, [s70.x, 406, s70.z]), 'standing spot remains inside bay')

  const bay100 = { ...bay70, fit: { ...bay70.fit, depthM: 10.0 } }
  const s100 = garageStanding(bay100) // default halfLength = 28 covers 56-cell polygon
  const lz100 = s100.x - 1000
  assert.ok(lz100 + 28 < 100 - 7, `default standing keeps 56-cell car rear (${lz100 + 28}) clear of D - 7 (${100 - 7})`)

  // Verify summon.ts remake spawns at SKY (spot.y + 3000), suppresses dismount on vanish(old), and places at wheel-rest clearance above floorYCells + 1.
  const calls = []
  const oldCar = { id: 10, alive: true, motor: { front: 0, feet: [] }, size: [56, 16, 22], low: [0, 0, 0], cells: new Int32Array(0), name: 'polygon', controls: 'drive' }
  const fakeAlive = {
    things: [oldCar],
    riding: oldCar,
    async spawn(making) {
      calls.push({ op: 'spawn', low: making.low })
      return { ...making, id: 11, alive: true }
    },
    where: () => ({ at: [1033, 405, 2000], rot: [0, 0, 0, 1], front: [1, 0, 0], com: [28, 6.5, 11] }),
    place(thing, at, rot) { calls.push({ op: 'place', id: thing.id, at, rot }) },
    vanish(thing, opts) { calls.push({ op: 'vanish', id: thing.id, opts }) },
    mount(thing) { calls.push({ op: 'mount', id: thing?.id ?? null }) },
  }
  const fleetData = {
    name: 'polygon',
    size: [56, 16, 22],
    cells: new Int32Array(56 * 16 * 22),
    controls: 'drive',
    motor: {
      front: 0, grip: 1.2, power: 140, top: 500, steer: 0.6, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 400,
      feet: [
        { at: [12, 3.0, 2], reach: 6.0, steers: false, drives: true },
        { at: [12, 3.0, 20], reach: 6.0, steers: false, drives: true },
        { at: [44, 3.0, 2], reach: 6.0, steers: true, drives: false },
        { at: [44, 3.0, 20], reach: 6.0, steers: true, drives: false },
      ],
    },
  }
  const summon = createCarSummon({
    land: { ground_at: () => 400, feet_at: () => 400, top_at: () => 7, world_kind: () => 0 },
    alive: fakeAlive,
    hud: { notice() {} },
    origin: () => ({ x: 1000, z: 2000, yaw: 0 }),
    street: () => null,
    loadFleetCar: async () => fleetData,
  })
  const remade = await summon.remake({ model: 'polygon', coat: 0 }, s70, oldCar)
  assert.ok(remade?.alive)
  const vanishCall = calls.find((c) => c.op === 'vanish')
  assert.deepEqual(vanishCall?.opts, { suppressDismount: true }, 'remake vanishes ridden car with suppressDismount')
  const spawnCall = calls.find((c) => c.op === 'spawn')
  assert.equal(spawnCall?.low[1], s70.y + 3000, 'deliver spawns at spot.y + 3000 (SKY) clear of bay walls')
  const placeCall = calls.find((c) => c.op === 'place')
  // ride = 0.6 * 6.0 - 3.0 = 0.6; floor top = 400 + 1; comY = 6.5 -> placed y = 408.1
  assert.ok(Math.abs(placeCall.at[1] - (400 + 1 + 6.5 + 0.6)) < 1e-6, `place sets wheel-rest clearance above floorYCells + 1 (got ${placeCall.at[1]})`)
})

test('decodeSurfaceMask downscales 2048x2048 masks during createImageBitmap on phone tier (#929)', async () => {
  const prevCreateBitmap = globalThis.createImageBitmap
  const prevOffscreen = globalThis.OffscreenCanvas
  const prevTier = setHeroSurfaceMaskTier(true)
  try {
    const bitmapCalls = []
    globalThis.createImageBitmap = async (_blob, opts) => {
      bitmapCalls.push(opts)
      const w = opts?.resizeWidth ?? 2048
      const h = opts?.resizeHeight ?? 2048
      return { width: w, height: h, close() {} }
    }
    globalThis.OffscreenCanvas = class {
      constructor(w, h) { this.width = w; this.height = h }
      getContext() {
        const w = this.width, h = this.height
        return {
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
        }
      }
    }
    const decoded = await decodeSurfaceMask(new ArrayBuffer(64), 2048)
    assert.equal(bitmapCalls.length, 1)
    assert.deepEqual(bitmapCalls[0], { premultiplyAlpha: 'none', colorSpaceConversion: 'none', resizeWidth: PHONE_SURFACE_MASK_SIDE, resizeHeight: PHONE_SURFACE_MASK_SIDE, resizeQuality: 'medium' })
    assert.equal(decoded.byteLength, PHONE_SURFACE_MASK_SIDE * PHONE_SURFACE_MASK_SIDE * 4)
  } finally {
    setHeroSurfaceMaskTier(prevTier > 0 && prevTier <= PHONE_SURFACE_MASK_SIDE)
    globalThis.createImageBitmap = prevCreateBitmap
    globalThis.OffscreenCanvas = prevOffscreen
  }
})

test('Option A-Lean (#1141): Early-Z solid pipeline for intact/crumpled cars, coarse 10 cm heatGrid/occupancy, and non-planar crater rim tagging', async () => {
  const prevG = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
    GPUColorWrite: globalThis.GPUColorWrite,
  }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage = { UNIFORM: 1, VERTEX: 2, INDEX: 4, COPY_DST: 8, STORAGE: 16 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 }
  globalThis.GPUColorWrite = { ALL: 15 }
  try {
    const { packHeroMesh } = await import('../sf/hero-mesh.mjs')
    const { createHash } = await import('node:crypto')
    const { HeroHeat } = await import('../page/hero-mesh.ts')
    const atlas = new Uint8Array(128 * 128 * 4).fill(128)
    const packed = packHeroMesh({
      vertices: Float32Array.of(
        4, 4, 4, 0, 0, -1, 0, 0,
        24, 4, 4, 0, 0, -1, 1, 0,
        24, 16, 4, 0, 0, -1, 1, 1,
      ),
      tags: Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      ranges: Uint32Array.of(0, 3, 0, 0),
      indices: Uint16Array.of(0, 1, 2),
      atlas,
    })
    const buf = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength)
    const sha = createHash('sha256').update(new Uint8Array(buf)).digest('hex')
    const pipelines = []
    const texWrites = []
    const texCreated = []
    const mockDevice = {
      limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
      lost: new Promise(() => {}),
      pushErrorScope() {},
      popErrorScope: async () => null,
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createBindGroupLayout: (d) => d,
      createPipelineLayout: (d) => d,
      createSampler: () => ({}),
      createBuffer: (d) => ({ size: d.size, label: d.label, destroy() {} }),
      createTexture: (d) => {
        const t = { label: d.label, size: d.size, format: d.format, createView: () => ({ tex: t }), destroy() {} }
        texCreated.push(t)
        return t
      },
      createBindGroup: (d) => d,
      createRenderPipeline: (d) => {
        const p = { label: d.label, fragEntry: d.fragment?.entryPoint, cullMode: d.primitive?.cullMode }
        pipelines.push(p)
        return p
      },
      createRenderPipelineAsync: async (d) => mockDevice.createRenderPipeline(d),
      queue: {
        writeBuffer() {},
        writeTexture(dst, data) {
          texWrites.push({ label: dst.texture.label, size: dst.texture.size, bytes: Uint8Array.from(data) })
        },
        onSubmittedWorkDone: async () => {},
      },
    }
    const renderer = await createHeroRenderer(mockDevice, async () => ({ ok: true, status: 200, arrayBuffer: async () => buf.slice(0) }), 'rgba16float')
    // Coarse 10 cm body (49x15x20 = 14,700 cells) backing a 196x60x80 HMS1 rest grid (per = 4).
    const coarseSize = [49, 15, 20]
    const restSize = [196, 60, 80]
    const coarseKinds = new Uint16Array(49 * 15 * 20).fill(12)
    const skin = await renderer.loadSkin('coarse-car', 1, {
      descriptor: { version: 1, url: '/coarse.hms', sha256: sha, byteLength: buf.byteLength },
      baseline: { size: coarseSize, kinds: coarseKinds, restSize, per: 4, origin: [0, 0, 0] },
    })
    assert.equal(skin.bytes.baseline, 0, 'zero GPU 3D baseline bytes allocated')
    assert.deepEqual(skin.heat.size, [49, 15, 20], 'lineage HeroHeat shrinks to coarse 10 cm resolution (64x smaller)')
    assert.equal(skin.heat.scale, 4)
    skin.heat.deposit([98, 30, 40], 12, 2, 1)
    assert.ok(skin.heat.at([98, 30, 40]) > 0.5, 'coarse HeroHeat accepts rest-space coordinates')
    assert.ok(skin.heat instanceof HeroHeat)

    const usedPipes = []
    const pass = {
      setPipeline(p) { usedPipes.push(p) },
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      drawIndexed() {},
      draw() {},
    }
    const dummy = {}
    const view = {
      vp: new Float32Array(16), eye: [0, 0, 0], sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1],
      ambient: [0.2, 0.2, 0.2, 1], tubeAnchor: [0, 0, 0], tubeLights: dummy, knobs: dummy,
    }
    const target = { width: 64, height: 64, format: 'rgba16float' }
    const temporal = { ndcJitter: [0, 0], writeVelocity: true, main: true }
    const worldMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

    // 1. Intact car draws strictly through Early-Z solid pipeline with zero discard and hardware backface culling.
    const intactFrame = renderer.prepare(view, target, temporal, [{ skin, worldMat }])
    intactFrame.recordOpaque(pass)
    assert.ok(intactFrame.drawn.solidCalls > 0 && intactFrame.drawn.carvedCalls === 0, 'intact car uses Early-Z solid pipeline')
    assert.equal(usedPipes.at(-1)?.fragEntry, 'colourVelSolid')
    assert.equal(usedPipes.at(-1)?.cullMode, 'back')
    intactFrame.discard()

    // 2. Actively carved car switches to carved pipeline, encodes 6-face + diagonal crater rim masks,
    //    and generates a non-empty 3D CUT_CORE carve collar + chassis backing buffer (#1141, #1146).
    const carvedCoarse = coarseKinds.slice()
    carvedCoarse[(2 * 20 + 1) * 49 + 4] = 0 // single 10 cm crater cell inside the triangle footprint (rest x=16..20, y=8..12, z=4..8)
    const carvedFrame = renderer.prepare(view, target, temporal, [{
      skin, worldMat, live: { kinds: carvedCoarse, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 1 },
    }])
    carvedFrame.recordOpaque(pass)
    assert.ok(carvedFrame.drawn.carvedCalls >= 2 && carvedFrame.drawn.solidCalls === 0,
      'non-planar carved car draws exterior + 3D CUT_CORE carve cap/backing on carved pipeline')
    assert.equal(usedPipes.at(-1)?.fragEntry, 'colourVel')
    const occWrite = texWrites.filter((w) => w.label === 'hero-r8uint').at(-1)
    assert.ok(occWrite, 'coarse occupancy uploaded on demand')
    assert.deepEqual(occWrite.size, coarseSize, 'live occupancy texture stays at coarse 10 cm resolution')
    // WebGPU 3D texture layout is (z * height + y) * width + x (`writeVolume` transposes y-z-x -> z-y-x).
    const texAt = (x, y, z) => (z * coarseSize[1] + y) * coarseSize[0] + x
    // -X face neighbor (3, 2, 1) borders carved (4, 2, 1) on its +X face -> bit 1 (rim) + bit 3 (+X mask = 2 << 2 = 8) = 10.
    assert.equal(occWrite.bytes[texAt(3, 2, 1)], 2 | (2 << 2),
      'face neighbor of non-planar carved cell carries rim bit + exact 6-face mask')
    // Diagonal 26-connected neighbor (3, 1, 1) of carved (4, 2, 1) carries diagonal rim tag 3 | ((+X | +Y) << 2).
    assert.equal(occWrite.bytes[texAt(3, 1, 1)], 3 | ((2 | 8) << 2),
      'diagonal 26-connected neighbor of non-planar carved cell carries diagonal rim tag + direction mask')
    // Far intact cell stays 1.
    assert.equal(occWrite.bytes[texAt(24, 7, 10)], 1,
      'far intact cell stays 1u with zero false rim tagging')
    carvedFrame.discard()

    // 2b. Capsule carve (non-planar laser/beam trench) also builds non-empty CUT_CORE cap geometry and 6-face rim masks (#1146).
    const capCoarse = coarseKinds.slice()
    for (let x = 2; x <= 5; x++) capCoarse[(2 * 20 + 1) * 49 + x] = 0
    const capFrame = renderer.prepare(view, target, temporal, [{
      skin, worldMat, live: { kinds: capCoarse, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 2 },
    }])
    capFrame.recordOpaque(pass)
    assert.ok(capFrame.drawn.carvedCalls >= 2 && capFrame.drawn.triangles > 10,
      'capsule-carved coarse car draws 3D non-planar carve collar & chassis backing')
    capFrame.discard()

    // 3. Removing a glass cell (kind 11) never paints crater soot (2u) or spawns non-planar carve caps.
    const glassPacked = packHeroMesh({
      vertices: Float32Array.of(
        5, 4, 4, 0, 0, -1, 0, 0,
        24, 4, 4, 0, 0, -1, 1, 0,
        24, 16, 4, 0, 0, -1, 1, 1,
      ),
      tags: Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      ranges: Uint32Array.of(0, 3, 0, 0),
      indices: Uint16Array.of(0, 1, 2),
      atlas,
    })
    const glassBuf = glassPacked.buffer.slice(glassPacked.byteOffset, glassPacked.byteOffset + glassPacked.byteLength)
    const glassSha = createHash('sha256').update(new Uint8Array(glassBuf)).digest('hex')
    const glassRenderer = await createHeroRenderer(mockDevice, async () => ({ ok: true, status: 200, arrayBuffer: async () => glassBuf.slice(0) }), 'rgba16float')
    const glassBaseline = coarseKinds.slice()
    glassBaseline[(10 * 20 + 10) * 49 + 24] = 11 // MAT_GLASS
    const glassSkin = await glassRenderer.loadSkin('coarse-glass-car', 1, {
      descriptor: { version: 1, url: '/coarse-glass.hms', sha256: glassSha, byteLength: glassBuf.byteLength },
      baseline: { size: coarseSize, kinds: glassBaseline, restSize, per: 4, origin: [0, 0, 0] },
    })
    const shattered = glassBaseline.slice()
    shattered[(10 * 20 + 10) * 49 + 24] = 0
    const glassFrame = glassRenderer.prepare(view, target, temporal, [{
      skin: glassSkin, worldMat, live: { kinds: shattered, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 1 },
    }])
    glassFrame.recordOpaque(pass)
    const glassOccWrite = texWrites.filter((w) => w.label === 'hero-r8uint').at(-1)
    assert.ok(glassOccWrite && glassOccWrite.bytes.every((b) => (b & 2) === 0),
      'shattering a glass cell leaves zero crater rim bits on neighboring cells')
    assert.equal(glassFrame.drawn.carvedCalls, 1,
      'shattering glass alone never emits spurious non-planar CUT_CORE carve caps')
    glassFrame.discard()

    // 3b. Adding a cut plane that owns all carved cells invalidates cached rim tags on the SAME revision and clears all rim bits.
    const occWritesBeforePlane = texWrites.filter((w) => w.label === 'hero-r8uint').length
    const planeFrame = renderer.prepare(view, target, temporal, [{
      skin, worldMat,
      live: { kinds: capCoarse, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 2 },
      planes: [[1, 0, 0, -25 * 4]],
    }])
    const occWritesAfterPlane = texWrites.filter((w) => w.label === 'hero-r8uint')
    assert.equal(occWritesAfterPlane.length, occWritesBeforePlane + 1, 'changing cut planes uploads a fresh occupancy texture on the same revision')
    const planeOccWrite = occWritesAfterPlane.at(-1)
    assert.ok(planeOccWrite.bytes.every((b) => (b & 2) === 0), 'planar Cleave plane owning all carved cells clears all non-planar rim bits')
    planeFrame.discard()

    // 3c. Non-planar structural carve opens engineBay sub-mesh visibility, while shattering glass alone (including shifted rest-box origin) keeps it hidden (#1146).
    const { heroSubMeshInstances } = await import('../page/hero-vehicle.ts')
    const subPiece = (more) => ({
      cell: 1, rot: [0, 0, 0, 1], pos: [0, 0, 0], born: { com: [0, 0, 0], size: restSize },
      hero: {
        skin, subs: [{ sub: { slot: 'engineBay', id: 'bay', visibility: 'engineBay' }, skin }],
        original: { kinds: glassBaseline, size: coarseSize }, front: 0, planes: [], ...more,
      },
    })
    assert.equal(heroSubMeshInstances(subPiece({}), [0, 0, 0]).length, 0, 'intact hood keeps engineBay sub-mesh hidden')
    assert.equal(heroSubMeshInstances(subPiece({ live: { kinds: shattered, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 1 } }), [0, 0, 0]).length, 0,
      'shattering glass alone never exposes engineBay sub-mesh while body panels stay intact (#1146)')
    assert.equal(heroSubMeshInstances(subPiece({
      original: { kinds: glassBaseline, size: coarseSize, origin: [-1, 0, 0] },
      live: { kinds: shattered, size: coarseSize, origin: [-1, 0, 0], scale: 0.25, revision: 1 },
    }), [0, 0, 0]).length, 0,
      'shattering glass alone with a shifted heroRestBox.low origin still keeps engineBay hidden (#1146)')
    // Fractional origin crop (`1.9 - 0.9 = 0.9999999999999999` in IEEE 754) rounds before indexing so structural carves are detected.
    const fracOrig = new Uint16Array(4 * 2 * 1).fill(12)
    fracOrig[0] = 11; fracOrig[4] = 11
    const fracLive = new Uint16Array(3 * 2 * 1).fill(12)
    fracLive[0] = 0 // removed steel cell at original (1, 0, 0)
    assert.equal(heroSubMeshInstances(subPiece({
      original: { kinds: fracOrig, size: [4, 2, 1], origin: [0.9, 0, 0] },
      live: { kinds: fracLive, size: [3, 2, 1], origin: [1.9, 0, 0], scale: 0.25, revision: 1 },
    }), [0, 0, 0]).length, 1,
      'fractional origin crop rounds relative offsets before indexing and detects removed structural cells (#1146)')
    assert.equal(heroSubMeshInstances(subPiece({ live: { kinds: carvedCoarse, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 2 } }), [0, 0, 0]).length, 1,
      'non-planar structural carve exposes engineBay sub-mesh behind carved holes (#1146)')
    assert.equal(heroSubMeshInstances(subPiece({ ejected: true, live: { kinds: carvedCoarse, size: coarseSize, origin: [0, 0, 0], scale: 0.25, revision: 2 } }), [0, 0, 0]).length, 0,
      'ejected plane-less carved debris chunk still carries zero sub-meshes')

    // 3d. A small triangle below maxSubEdge whose 3 vertices are all covered still emits a 3D collar (even with backWall=false)
    // when an edge clips across a removed cell corner (#1146).
    const clipPacked = packHeroMesh({
      vertices: Float32Array.of(
        0.9, 1.2, 0.5, 0, 0, -1, 0, 0,
        1.2, 0.9, 0.5, 0, 0, -1, 1, 0,
        0.9, 0.9, 0.5, 0, 0, -1, 0, 1,
      ),
      tags: Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      ranges: Uint32Array.of(0, 3, 0, 0),
      indices: Uint16Array.of(0, 1, 2),
      atlas,
    })
    const clipBuf = clipPacked.buffer.slice(clipPacked.byteOffset, clipPacked.byteOffset + clipPacked.byteLength)
    const clipSha = createHash('sha256').update(new Uint8Array(clipBuf)).digest('hex')
    const clipRenderer = await createHeroRenderer(mockDevice, async () => ({ ok: true, status: 200, arrayBuffer: async () => clipBuf.slice(0) }), 'rgba16float')
    const clipSize = [2, 2, 2]
    const clipBase = new Uint16Array(8).fill(12)
    const clipSkin = await clipRenderer.loadSkin('corner-clip', 1, {
      descriptor: { version: 1, url: '/clip.hms', sha256: clipSha, byteLength: clipBuf.byteLength },
      baseline: { size: clipSize, kinds: clipBase, restSize: clipSize, per: 1, origin: [0, 0, 0] },
    })
    const clipLive = clipBase.slice()
    // Remove cell (1, 1, 0) and (1, 1, 1); triangle edge (0.9,1.2) -> (1.2,0.9) crosses (1.05,1.05) inside (1,1,0).
    clipLive[(1 * 2 + 0) * 2 + 1] = 0
    clipLive[(1 * 2 + 1) * 2 + 1] = 0
    const clipFrame = clipRenderer.prepare(view, target, temporal, [{
      skin: clipSkin, worldMat, live: { kinds: clipLive, size: clipSize, origin: [0, 0, 0], scale: 1, revision: 1 },
    }])
    clipFrame.recordOpaque(pass)
    assert.ok(clipFrame.drawn.carvedCalls >= 2 && clipFrame.drawn.triangles > 1,
      'small corner-clipping triangle emits 3D collar cap even when all three vertices are covered and backWall is false')
    clipFrame.discard()
    clipSkin.release()
    clipRenderer.destroy()

    // 4. Ejected opaqueGlass skins skip the backface-culled merged solid pipeline so inner faces stay visible.
    const ejectedSkin = await renderer.loadSkin('coarse-car-ejected', 1, {
      descriptor: { version: 1, url: '/coarse.hms', sha256: sha, byteLength: buf.byteLength },
      baseline: { size: coarseSize, kinds: coarseKinds, restSize, per: 4, origin: [0, 0, 0] },
    })
    const ejectedFrame = renderer.prepare(view, target, temporal, [{ skin: ejectedSkin, worldMat, opaqueGlass: true, ejected: true }])
    ejectedFrame.recordOpaque(pass)
    assert.equal(usedPipes.at(-1)?.cullMode, 'none', 'ejected opaqueGlass keeps cullMode none instead of backface-culled merged solid')
    ejectedFrame.discard()
    ejectedSkin.release()

    glassSkin.release()
    glassRenderer.destroy()
    renderer.destroy()

    // 5. Beauty and shadow passes share one single owner for crash-field & rig vertex deformation (#1141).
    const { HERO_CRASH_MOVE_WGSL, HERO_SHADER, HERO_SHADOW_WGSL } = await import('../page/hero-mesh.ts')
    assert.ok(HERO_CRASH_MOVE_WGSL.includes('fn crashMove(') && HERO_CRASH_MOVE_WGSL.includes('fn rigGroup('),
      'HERO_CRASH_MOVE_WGSL owns crashMove and rigGroup')
    assert.ok(HERO_SHADER.includes(HERO_CRASH_MOVE_WGSL),
      'HERO_SHADER includes HERO_CRASH_MOVE_WGSL verbatim')
    assert.ok(HERO_SHADOW_WGSL.includes(HERO_CRASH_MOVE_WGSL),
      'HERO_SHADOW_WGSL includes HERO_CRASH_MOVE_WGSL verbatim')
    assert.equal(HERO_SHADOW_WGSL.split('fn crashMove(').length - 1, 1,
      'HERO_SHADOW_WGSL defines crashMove exactly once via shared HERO_CRASH_MOVE_WGSL')
    assert.equal(HERO_SHADOW_WGSL.includes('shadowCrashPos'), false,
      'HERO_SHADOW_WGSL keeps zero duplicate shadowCrashPos copy')
    assert.ok(HERO_SHADER.includes(`let coarse = (mode & ${1 << 18}u) != 0u;`),
      'liverySecondary checks COARSE_SKIN rather than OPAQUE_GLASS so full-skin opaqueGlass cars keep per-part livery')
  } finally {
    Object.assign(globalThis, prevG)
  }
})

test('heroWindscreenFrit measures each car\'s own raked windscreen without clipping high windscreens or side glass (#1137)', () => {
  const smoothstep = (e0, e1, x) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }
  // Build a Marconi-Polygon-like high shallow-raked windscreen (y 48..70 out of 76 = 0.63..0.92, forwardN ~0.30),
  // plus side windows (|nz| ~0.97) and a rear window (nx ~-0.35), packed through packHeroMesh.
  const size = [228, 76, 96]
  const verts = [], tags = [], idx = []
  const addQuad = (pts, n) => {
    const base = verts.length / 8
    for (let i = 0; i < 4; i++) {
      verts.push(pts[i][0], pts[i][1], pts[i][2], n[0], n[1], n[2], (i === 1 || i === 2) ? 0.8 : 0.2, i >= 2 ? 0.8 : 0.2)
      tags.push(1, 0, 0, 11) // layer GLASS, part GLASS_FIXED
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  const [nySteps, nzSteps] = [10, 12]
  const y0 = 48.5, y1 = 70.1, xFoot = 196.5, xHead = 130.5, hwFoot = 33.8, hwHead = 29.7
  for (let iy = 0; iy < nySteps; iy++) {
    for (let iz = 0; iz < nzSteps; iz++) {
      const pt = (u, v) => {
        const y = y0 + (y1 - y0) * v
        const x = xFoot + (xHead - xFoot) * v
        const hw = hwFoot + (hwHead - hwFoot) * v
        return [x, y, 48 + (u * 2 - 1) * hw]
      }
      // Subtle normal ripple across the old 0.30 cliff (0.27..0.33), exactly as on the Polygon's upper windscreen.
      const nx = 0.27 + 0.06 * ((iy + iz) % 2)
      const ny = Math.sqrt(1 - nx * nx)
      addQuad([pt(iz / nzSteps, iy / nySteps), pt((iz + 1) / nzSteps, iy / nySteps),
        pt((iz + 1) / nzSteps, (iy + 1) / nySteps), pt(iz / nzSteps, (iy + 1) / nySteps)], [nx, ny, 0])
    }
  }
  // Side glass + rear glass that must never receive windscreen frit.
  addQuad([[130, 50, 14], [190, 50, 14], [190, 66, 18], [130, 66, 18]], [0.02, 0.24, -0.97])
  addQuad([[130, 50, 82], [190, 50, 82], [190, 66, 78], [130, 66, 78]], [0.02, 0.24, 0.97])
  addQuad([[20, 44, 24], [20, 44, 72], [42, 58, 68], [42, 58, 28]], [-0.35, 0.94, 0])
  const packed = packHeroMesh({
    vertices: new Float32Array(verts), tags: new Uint8Array(tags),
    ranges: new Uint32Array([0, idx.length, 1, 0]), indices: new Uint16Array(idx),
    atlas: new Uint8Array(128 * 128 * 4),
  })
  const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  const vCount = dv.getUint32(8, true), rCount = dv.getUint32(16, true)
  const vOff = 32 + rCount * 16
  const mesh = { vertices: new Uint8Array(packed.buffer, packed.byteOffset + vOff, vCount * 20) }

  const frit = heroWindscreenFrit(mesh, size, false, false)
  assert.ok(frit, 'measures windscreen frit bounds for a real windscreen')
  assert.ok(Math.abs(frit.yFoot - y0) < 1.0, `yFoot ${frit.yFoot} matches ${y0}`)
  assert.ok(Math.abs(frit.yHeader - y1) < 1.0, `yHeader ${frit.yHeader} matches ${y1}`)
  assert.ok(Math.abs(frit.halfWFoot - hwFoot) < 1.5, `halfWFoot ${frit.halfWFoot} matches ${hwFoot}`)
  assert.ok(Math.abs(frit.halfWHeader - hwHead) < 1.5, `halfWHeader ${frit.halfWHeader} matches ${hwHead}`)
  assert.ok(frit.rake > 2.8 && frit.rake < 3.6, `rake ${frit.rake} reflects shallow Polygon angle`)

  // Mirror the WGSL shader frit evaluation: upper windscreen interior above 0.874*size.y (y=67.5) stays clear (0 frit)
  // regardless of forwardN crossing 0.30, while the actual header edge (y=69.9) gets frit, and side/rear glass stay 0.
  const evalFrit = (x, y, z, nx, nz) => {
    const wsMask = smoothstep(0.04, 0.14, nx) * smoothstep(0.55, 0.35, Math.abs(nz))
      * smoothstep(frit.alongMin - 2, frit.alongMin + 1, x)
    if (wsMask <= 0) return 0
    const lat = Math.abs(z - size[2] * 0.5)
    const tY = Math.max(0, Math.min(1, (y - frit.yFoot) / Math.max(frit.yHeader - frit.yFoot, 1)))
    const hw = frit.halfWFoot + (frit.halfWHeader - frit.halfWFoot) * tY
    const edge = Math.min(Math.min((y - frit.yFoot) * frit.rake / 4.0, (frit.yHeader - y) * frit.rake / 3.2), (hw - lat) / 2.4)
    return (1 - smoothstep(1.0, 1.6, edge)) * wsMask
  }
  // Upper interior (y = 67.5 > 0.874 * 76 = 66.4!) with forwardN = 0.33 (above old 0.3 cliff): must stay clear!
  assert.equal(evalFrit(140, 67.5, 48, 0.33, 0), 0, 'upper windscreen interior above 0.874*H stays clear')
  assert.equal(evalFrit(140, 67.5, 34, 0.33, 0), 0, 'upper windscreen off-center interior stays clear')
  // Actual header perimeter (y = 69.9) gets ceramic frit.
  assert.ok(evalFrit(132, 69.9, 48, 0.30, 0) > 0.8, 'actual windscreen header edge receives frit')
  // Side glass & rear glass stay 0.
  assert.equal(evalFrit(160, 58, 16, 0.02, -0.97), 0, 'side glass receives zero windscreen frit')
  assert.equal(evalFrit(30, 52, 48, -0.35, 0), 0, 'rear glass receives zero windscreen frit')

  // Reversed (-X, frontNegative=true) and Z-facing (+Z, frontZ=true) cars measure the same windscreen bounds,
  // and gently bowed upper corners stay inside alongMin without pulling in side windows.
  const buildOriented = (transformPos, transformNorm, bow = 0) => {
    const ov = [], ot = [], oi = []
    for (let iy = 0; iy < nySteps; iy++) {
      for (let iz = 0; iz < nzSteps; iz++) {
        const pt = (u, v) => {
          const y = y0 + (y1 - y0) * v
          const latFrac = Math.abs(u * 2 - 1)
          const x = xFoot + (xHead - xFoot) * v - bow * v * latFrac * latFrac
          const hw = hwFoot + (hwHead - hwFoot) * v
          return transformPos([x, y, 48 + (u * 2 - 1) * hw])
        }
        const n = transformNorm([0.30, Math.sqrt(1 - 0.09), 0])
        const base = ov.length / 8
        for (const [i, p] of [pt(iz / nzSteps, iy / nySteps), pt((iz + 1) / nzSteps, iy / nySteps),
          pt((iz + 1) / nzSteps, (iy + 1) / nySteps), pt(iz / nzSteps, (iy + 1) / nySteps)].entries()) {
          ov.push(p[0], p[1], p[2], n[0], n[1], n[2], (i === 1 || i === 2) ? 0.8 : 0.2, i >= 2 ? 0.8 : 0.2)
          ot.push(1, 0, 0, 11)
        }
        oi.push(base, base + 1, base + 2, base, base + 2, base + 3)
      }
    }
    const p = packHeroMesh({
      vertices: new Float32Array(ov), tags: new Uint8Array(ot),
      ranges: new Uint32Array([0, oi.length, 1, 0]), indices: new Uint16Array(oi),
      atlas: new Uint8Array(128 * 128 * 4),
    })
    const pdv = new DataView(p.buffer, p.byteOffset, p.byteLength)
    return { vertices: new Uint8Array(p.buffer, p.byteOffset + 32 + 16, pdv.getUint32(8, true) * 20) }
  }
  const negMesh = buildOriented(([x, y, z]) => [size[0] - x, y, z], ([nx, ny, nz]) => [-nx, ny, nz], 3)
  const negFrit = heroWindscreenFrit(negMesh, size, false, true)
  assert.ok(negFrit, 'measures frontNegative (-X) windscreen')
  assert.ok(Math.abs(negFrit.yFoot - y0) < 1.0 && Math.abs(negFrit.yHeader - y1) < 1.0, 'frontNegative y bounds match')
  assert.ok(negFrit.alongMin <= xHead - 2.0, `bowed upper corners included in alongMin (${negFrit.alongMin} <= ${xHead - 2})`)

  const zSize = [size[2], size[1], size[0]]
  const zMesh = buildOriented(([x, y, z]) => [z, y, x], ([nx, ny, nz]) => [nz, ny, nx])
  const zFrit = heroWindscreenFrit(zMesh, zSize, true, false)
  assert.ok(zFrit, 'measures frontZ (+Z) windscreen')
  assert.ok(Math.abs(zFrit.yFoot - y0) < 1.0 && Math.abs(zFrit.yHeader - y1) < 1.0, 'frontZ y bounds match')
  assert.ok(Math.abs(zFrit.halfWFoot - hwFoot) < 1.5 && Math.abs(zFrit.halfWHeader - hwHead) < 1.5, 'frontZ width bounds match')

  // Tiny 2-triangle test pane returns null (no spurious frit on unit test quads).
  const tinyVerts = Float32Array.of(0, 0, 0, 0.4, 0.9, 0, 0, 0, 10, 0, 0, 0.4, 0.9, 0, 1, 0, 10, 10, 10, 0.4, 0.9, 0, 1, 1)
  const tinyPacked = packHeroMesh({
    vertices: tinyVerts, tags: Uint8Array.of(1, 0, 0, 11, 1, 0, 0, 11, 1, 0, 0, 11),
    ranges: Uint32Array.of(0, 3, 1, 0), indices: Uint16Array.of(0, 1, 2), atlas: new Uint8Array(128 * 128 * 4),
  })
  const tdv = new DataView(tinyPacked.buffer, tinyPacked.byteOffset, tinyPacked.byteLength)
  const tinyMesh = { vertices: new Uint8Array(tinyPacked.buffer, tinyPacked.byteOffset + 32 + 16, tdv.getUint32(8, true) * 20) }
  assert.equal(heroWindscreenFrit(tinyMesh, size, false, false), null, 'tiny synthetic glass quad skips windscreen frit')
})

test('decodeKept applies exact custom pink tint + brushed/OEM paintMaterialId instead of clearing POLISHED_BIT to white (#930)', async () => {
  const prevLocation = globalThis.location
  globalThis.location = { href: 'http://localhost/', hostname: 'localhost' }
  try {
    const hvMod = await import('../page/hero-vehicle.ts')
    const { decodeKept } = createStreetAndKept({
      query: new URLSearchParams('boards=0'),
      far: null,
      me: {},
      getHeroVehicleMod: () => hvMod,
      setHeroVehicleMod: () => {},
    })
    // RLE single run of 8 cells with paint role + red factory palette entry + POLISHED_BIT (128)
    const kept = {
      size: [2, 2, 2],
      body: {
        palette: [0, (20 << 8) | 12 | 128],
        roles: ['air', 'paint'],
        runs: Buffer.from([8, 1]).toString('base64'),
      },
      heroMesh: { url: 'abc.hms', sha256: 'abc', bytes: 100 },
      heroCharts: [{ part: 0, chart: 0, bounds: [0, 0, 1, 1] }],
      motor: { type: 'car', front: [0, 0, -1], power: 1, grip: 1 },
    }
    const pink = coatOf({ colour: '#ff69b4', finish: 3 })
    const painted = await decodeKept('http://localhost/cars/suv.json', kept, pink.colour << 8, pink.matte, { hex: pink.hex, finish: pink.finish })
    assert.ok(painted.hero, 'hero payload exists for mesh car')
    assert.equal(painted.hero.paintMaterialId, 3, 'Brushed finish sets paintMaterialId 3')
    assert.ok(painted.hero.tint && painted.hero.tint[0] > 0.9 && painted.hero.tint[1] < 0.25 && painted.hero.tint[2] > 0.4,
      `pink brushed keeps pink tint rather than falling back to white (got ${JSON.stringify(painted.hero.tint)})`)

    // Factory colour + Satin (finish 2, matte=true) with undefined paint keeps factory appearance + livery intact while overriding finish
    // and preserves ALPINE_WHITE tint so OEM_MATERIALS[id].baseColor does not tint a factory-white car red (#930).
    const factorySatin = coatOf({ colour: '', finish: 2 })
    const keptWhite = await decodeKept('http://localhost/cars/suv.json', kept, undefined, factorySatin.matte, { hex: factorySatin.hex, finish: factorySatin.finish })
    assert.equal(keptWhite.hero.paintMaterialId, 2, 'finish-only sets paintMaterialId 2')
    assert.deepEqual(keptWhite.hero.tint, [0.80, 0.81, 0.82, 1], 'finish-only with Factory colour preserves ALPINE_WHITE tint')

    const factoryGloss = coatOf({ colour: '', finish: 4 })
    const keptGlossWhite = await decodeKept('http://localhost/cars/suv.json', kept, undefined, factoryGloss.matte, { hex: factoryGloss.hex, finish: factoryGloss.finish })
    assert.equal(keptGlossWhite.hero.paintMaterialId, 4, 'finish-only Gloss sets paintMaterialId 4')
    assert.deepEqual(keptGlossWhite.hero.tint, [0.80, 0.81, 0.82, 1], 'Gloss finish with Factory colour preserves ALPINE_WHITE tint')

    // Coated factory colour + Satin (finish 2, matte=true) preserves coat palette colour instead of stripping POLISHED_BIT
    const satined = await decodeKept('http://localhost/cars/suv.json', kept, 20 << 8, factorySatin.matte, { hex: factorySatin.hex, finish: factorySatin.finish })
    assert.equal(satined.hero.paintMaterialId, 2, 'Satin finish sets paintMaterialId 2')
    assert.ok(satined.hero.tint && satined.hero.tint[0] > satined.hero.tint[1] * 2, 'factory red stays red when matte/satin')

    // Distinct material IDs for every OEM finish (Metallic=0, Pearl=1, Satin=2, Brushed=3, Gloss=4)
    for (const id of [0, 1, 2, 3, 4]) {
      const c = coatOf({ colour: '#2266cc', finish: id })
      const out = await decodeKept('http://localhost/cars/suv.json', kept, c.colour << 8, c.matte, { hex: c.hex, finish: c.finish })
      assert.equal(out.hero.paintMaterialId, id, `finish ${id} sets paintMaterialId=${id}`)
    }

    // Valet-summoned mesh car ('color' in car -> buildCar) forwards matte + respray { hex, finish } to loadFleetCar (#930).
    let fleetArgs = null
    const valSummon = createCarSummon({
      land: { ground_at: () => 400, feet_at: () => 400, top_at: () => 7, world_kind: () => 0 },
      alive: { vanish() {}, spawn: async () => 1, mount() {}, place() {}, where: () => ({ at: [0, 0, 0], front: [0, 0, -1], yaw: 0 }) },
      hud: { notice() {} },
      origin: () => ({ x: 1000, z: 2000, yaw: 0 }),
      street: () => null,
      loadFleetCar: async (model, paint, matte, respray) => {
        fleetArgs = { model, paint, matte, respray }
        return painted
      },
    })
    await valSummon.remake({ model: 'suv', color: 'Red', respray: coatOf({ colour: '#ff69b4', finish: 3 }) }, { x: 1000, y: 400, z: 2000, yaw: 0 })
    assert.deepEqual(fleetArgs, { model: 'suv', paint: 12 | (coatOf({ colour: '#ff69b4', finish: 3 }).colour << 8), matte: true, respray: { hex: '#ff69b4', finish: 3 } })
  } finally {
    globalThis.location = prevLocation
  }
})

test('a cockpit sub-mesh front door card swings on the exterior hinge and leaves with its panel (#1409)', async () => {
  const { heroDoorFLPivot } = await import('../page/hero-mesh.ts')
  const { heroInstance, heroSubMeshInstances, invertAffine4 } = await import('../page/hero-vehicle.ts')
  const P = HERO_PART_ID
  const meshOf = (...parts) => {
    const vertices = new Uint8Array(20 * 8 * parts.length)
    parts.forEach((part, k) => { for (let v = 0; v < 8; v++) vertices[(k * 8 + v) * 20 + 19] = part })
    return { vertices }
  }
  const size = [184, 60, 80]
  // The exterior's pivot reaches a mesh that carries a DOOR_FL card; a mesh without one (legacy cockpit) stays unhinged.
  const exact = [110.5, 20, 4]
  assert.deepEqual(heroDoorFLPivot(meshOf(P.COCKPIT, P.DOOR_FL, P.DOOR_FR), size, false, false, exact), exact, 'card mesh turns on the exact exterior hinge')
  assert.equal(heroDoorFLPivot(meshOf(P.COCKPIT), size, false, false, exact), null, 'a legacy cockpit with no door card never rotates')
  assert.equal(heroDoorFLPivot(meshOf(P.COCKPIT, P.DOOR_FR), size, false, false, exact), null, 'a lone DOOR_FR card never rotates (only the driver door opens)')
  assert.notEqual(heroDoorFLPivot(meshOf(P.DOOR_FL), size, false, false), null, 'no exact pivot: the mesh keeps its own bounds-derived pivot')
  // Affine inverse.
  const t = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 7, -3, 5, 1]
  const inv = invertAffine4(t)
  assert.deepEqual([inv[0] * 7 + inv[12], inv[5] * -3 + inv[13], inv[10] * 5 + inv[14]], [0, 0, 0], 'inverse maps the translation back to the origin')
  assert.equal(invertAffine4(new Array(16).fill(0)), null)

  const released = []
  const skin = (id, extra = {}) => ({ id, release: () => released.push(id), ...extra })
  const hinge = [110.5, 20, 4]
  const sub = (slot, transform) => ({ sub: { slot, id: slot, visibility: 'always', ...(transform ? { transform } : {}) }, skin: skin(slot) })
  const subs = [sub('cockpit', [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, -2, 1]), sub('boltOn')]
  const piece = (more = {}, hero = {}) => ({
    cell: 0.25, rot: [0, 0, 0, 1], pos: [100, 10, 100], born: { com: [0, 0, 0], size: [10, 10, 10] },
    deform: { impactCount: 0 },
    hero: { skin: skin('body', { doorFLHinge: (fz, fn) => (fz === false && fn === false ? hinge : null) }), subs, original: {}, front: 0, planes: [], tint: [1, 0, 0, 1], partMask: HERO_ALL_PARTS, ...hero },
    ...more,
  })
  const at = (p) => heroSubMeshInstances(p, [0, 0, 0], { eye: [100, 10, 101] })
  const byId = (list, id) => list.find((i) => i.skin.id === id)

  const body = piece({ doorFL: 0.8 })
  const surface = { heat: .8, speedKmh: 120, grime: .35 }
  const parent = heroInstance(body, [0, 0, 0], { surface, rain: .9 })
  const open = heroSubMeshInstances(body, [0, 0, 0], { parent })
  assert.equal(byId(open, 'boltOn').surface, surface, 'bolt-ons share the live body motion sample')
  assert.equal(byId(open, 'boltOn').rain, .9, 'bolt-ons inherit rain')
  assert.deepEqual(byId(open, 'cockpit').doorFLHinge, [100.5, 20, 6], 'the exterior hinge, through the inverse of the sub transform, in cockpit rest cells')
  assert.equal(byId(open, 'cockpit').doorFLOpen, 0.8, 'the cockpit turns by the exterior angle')
  assert.equal(byId(open, 'boltOn').doorFLHinge, undefined, 'an independent accessory keeps its own behaviour')
  assert.equal(byId(open, 'boltOn').partMask, HERO_ALL_PARTS)
  assert.equal(byId(open, 'cockpit').partMask, HERO_ALL_PARTS, 'door still on: every card shows')
  assert.equal(byId(at(piece({})), 'cockpit').doorFLHinge, undefined, 'door closed: no override')
  assert.equal(byId(at(piece({ doorFL: 0.8 }, { skin: skin('body') })), 'cockpit').doorFLHinge, undefined, 'skin with no DOOR_FL: no override, legacy path')

  const gone = (...bits) => (HERO_ALL_PARTS & ~bits.reduce((m, b) => m | (1 << b), 0)) >>> 0
  const fl = at(piece({ doorFL: 0 }, { partMask: gone(P.DOOR_FL) }))
  assert.equal(byId(fl, 'cockpit').partMask, gone(P.DOOR_FL), 'a detached driver panel drops its card, keeps the passenger card')
  const fr = at(piece({}, { partMask: gone(P.DOOR_FR) }))
  assert.equal(byId(fr, 'cockpit').partMask, gone(P.DOOR_FR), 'a detached passenger panel drops its card, keeps the driver card')
  const both = at(piece({}, { partMask: gone(P.DOOR_FL, P.DOOR_FR, P.HOOD) }))
  assert.equal(byId(both, 'cockpit').partMask, gone(P.DOOR_FL, P.DOOR_FR), 'both cards go with both panels; COCKPIT parts stay')
  assert.equal(byId(both, 'cockpit').partMask & (1 << P.COCKPIT), 1 << P.COCKPIT)
  const rear = at(piece({}, { partMask: gone(P.DOOR_RL) }))
  assert.equal(byId(rear, 'cockpit').partMask, HERO_ALL_PARTS, 'a rear door leaving never touches the cockpit')
  assert.equal(byId(both, 'boltOn').partMask, HERO_ALL_PARTS, 'accessories keep every part')
})
