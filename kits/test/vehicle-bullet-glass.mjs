// Automated detector & verification for #2266: realistic bullet impacts on automotive glass
// (laminated windscreen hole + growing radial/concentric crack web vs tempered side/rear full-pane
// shatter via #2186 shards + audio) and bare-metal-ringed metal bullet hole decals.
//
// Default CPU mode (`node kits/test/vehicle-bullet-glass.mjs`, < 1 s):
//   1. Verifies pane glass types from sculpted package roles (Windshield laminated; Backlight,
//      Door_FL, Door_FR, Quarter_L, Quarter_R tempered) AND geometric forward-axis fallback when a
//      sculpted GLB carries no authored pane roles.
//   2. Fires real `createCombatTools` rifle bullets at every pane type of a decoded sculpted car:
//      - Tempered panes (`Backlight`, `Door_FL`, `Door_FR`, `Quarter_L`, `Quarter_R`) shatter whole-pane
//        through the #2186 crash-shatter path (tumbling shards + dice + shatter audio once, frit kept).
//      - Laminated windscreen (`Windshield`) stays intact inside its frame with `crackWebCount >= 1`
//        after hit 1, grows monotonically with hits 2..4, packs hub/count into `SculptedPose.dash.yzw`,
//        and clears cleanly on repair.
//      - Shooting a body panel below the beltline does NOT trigger glass shatter/cracking.
//   3. Verifies WGSL single-exit `vehicleDamageGlassBulletHole`, zero `discard`, zero reserved-word
//      misuse, `decals.ts` bare-metal ring on `metalSlag`, and CPU-mirror laminated hole contrast
//      against real-photo laminated glass bullet-impact bounds.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs submit gpu -- node kits/test/vehicle-bullet-glass.mjs --gpu`):
//   Compiles `SCULPTED_CAR_COLOR_WGSL` on Dawn and executes `vs_sculpted` + `fs_sculpted_glass` over
//   intact, 1-hit laminated bullet-hole, and 3-hit laminated bullet-hole windshields, asserting
//   real-photo-derived Michelson & collar-to-glass contrast bounds and monotonic web growth.
import assert from 'node:assert/strict'
import { createCombatTools } from '../combat/combat-tools.ts'
import { VehicleDeformation } from '../../engine/page/crash-field.ts'
import { DECAL_WGSL } from '../../engine/page/decals.ts'
import { decodeSculptedGlb, SCULPTED_PANE_ID, SCULPTED_VERTEX_STRIDE } from '../../engine/page/sculpted-car-decode.ts'
import { sculptedCarFit, VALOR_DUELIST_MANIFEST } from '../../engine/page/sculpted-car-manifest.ts'
import { streetShotLander } from '../open-world/street/street-shot.ts'
import { fillSculptedRig, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, sculptedVisiblePartRanges } from '../../engine/page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL } from '../../engine/page/sculpted-car-shader.ts'
import * as glassDmg from '../../engine/page/vehicle-damage-glass.ts'
import { VEHICLE_DAMAGE_WGSL } from '../../engine/page/vehicle-damage-wgsl.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
// Review-fix checks (#2266) record their failure and carry on, so one run reports every broken item.
const reviewFailures = []
const review = async (name, fn) => {
  try {
    await fn()
    ok(name)
  } catch (err) {
    reviewFailures.push(name)
    console.error(`  FAIL ${name}: ${err?.message ?? err}`)
  }
}
/** Glass-batch index count the runtime would draw for `glassEval` (the spans `draw.ts` issues). */
const drawnGlassIndices = (dec, glassEval, extra = {}) => {
  const batch = dec.batches.find((b) => b.glass)
  const hm = glassEval.hiddenMask
  const spans = sculptedVisiblePartRanges(batch.partRanges, hm.partMask, hm.shatteredGlass, true, [], hm.shatteredPanes ?? 0)
  const drawn = new Set()
  for (const sp of spans) for (let i = sp.first; i < sp.first + sp.count; i++) drawn.add(i)
  const byPane = {}
  for (const r of batch.partRanges) {
    let n = 0
    for (let i = r.first; i < r.first + r.count; i++) if (drawn.has(i)) n++
    byPane[r.paneId] = (byPane[r.paneId] ?? 0) + n
  }
  return { total: drawn.size, byPane, ...extra }
}
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

// Real-photo-derived contrast floor for a bullet entry hole in laminated automotive safety glass:
// Reference physical measurement (typical 5.56/9mm impact on tinted laminated windscreen in daylight):
//   - Dark punched entry bore interior: reflectance ~1-3% (linear L_core ~ 0.01-0.03)
//   - Pulverized white laminated PVB collar directly around the bore: reflectance ~50-85% (linear L_collar ~ 0.45-0.85)
//   - Surrounding intact solar-tinted windscreen glass: reflectance ~6-16% (linear L_glass ~ 0.06-0.16)
//   => Michelson contrast (L_collar - L_core) / (L_collar + L_core) >= 0.60, and L_collar / L_glass >= 2.2.
const PHOTO_MIN_HOLE_COLLAR_MICHELSON = 0.60
const PHOTO_MIN_COLLAR_TO_GLASS_RATIO = 2.2

function buildSculptedSixPaneGlb({ omitPaneRoles = false, keepRoles = null } = {}) {
  const chunks = []
  let byteOffset = 0
  const bufferViews = []
  const accessors = []

  const pushTyped = (arr, componentType, type) => {
    const pad = (4 - (byteOffset & 3)) & 3
    if (pad) {
      chunks.push(new Uint8Array(pad))
      byteOffset += pad
    }
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
    const bvIdx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: u8.byteLength })
    chunks.push(u8)
    byteOffset += u8.byteLength
    const count = type === 'VEC3' ? arr.length / 3 : arr.length
    const accIdx = accessors.length
    accessors.push({ bufferView: bvIdx, componentType, count, type })
    return accIdx
  }

  const makeQuadPrim = (verts, normal, matIndex) => {
    const pos = new Float32Array(verts.flat())
    const nrm = new Float32Array([normal, normal, normal, normal].flat())
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3])
    return {
      attributes: {
        POSITION: pushTyped(pos, 5126, 'VEC3'),
        NORMAL: pushTyped(nrm, 5126, 'VEC3'),
      },
      indices: pushTyped(idx, 5123, 'SCALAR'),
      material: matIndex,
    }
  }

  const materials = [
    { name: 'VLR urethane', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], roughnessFactor: 0.2, metallicFactor: 0.7 } },
    { name: 'Solar glass', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.14, 0.16, 1], roughnessFactor: 0.05, metallicFactor: 0 }, extensions: { KHR_materials_transmission: { transmissionFactor: 0.92 } } },
    { name: 'Ceramic | screen border', pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], roughnessFactor: 0.45, metallicFactor: 0 } },
  ]

  const bodyVerts = [[-2.1, 0.4, -0.9], [2.1, 0.4, -0.9], [2.1, 0.4, 0.9], [-2.1, 0.4, 0.9]]
  const wsVerts = [[1.10, 0.96, -0.75], [1.10, 0.96, 0.75], [0.27, 1.38, 0.62], [0.27, 1.38, -0.62]]
  const blVerts = [[-1.45, 1.02, -0.64], [-1.45, 1.02, 0.64], [-0.78, 1.36, 0.54], [-0.78, 1.36, -0.54]]
  const doorFlVerts = [[0.45, 0.96, -0.82], [-0.30, 0.96, -0.82], [-0.25, 1.34, -0.66], [0.35, 1.34, -0.66]]
  const doorFrVerts = [[0.45, 0.96, 0.82], [-0.30, 0.96, 0.82], [-0.25, 1.34, 0.66], [0.35, 1.34, 0.66]]
  const qtrLVerts = [[-0.55, 0.98, -0.80], [-1.15, 1.02, -0.76], [-1.05, 1.32, -0.62], [-0.50, 1.34, -0.64]]
  const qtrRVerts = [[-0.55, 0.98, 0.80], [-1.15, 1.02, 0.76], [-1.05, 1.32, 0.62], [-0.50, 1.34, 0.64]]

  const meshes = [
    { name: 'BodyMesh', primitives: [makeQuadPrim(bodyVerts, [0, 1, 0], 0)] },
    { name: 'WsMesh', primitives: [makeQuadPrim(wsVerts, [0.45, 0.89, 0], 1), makeQuadPrim(wsVerts, [0.45, 0.89, 0], 2)] },
    { name: 'BlMesh', primitives: [makeQuadPrim(blVerts, [-0.45, 0.89, 0], 1), makeQuadPrim(blVerts, [-0.45, 0.89, 0], 2)] },
    { name: 'DoorFlMesh', primitives: [makeQuadPrim(doorFlVerts, [0, 0.25, -0.97], 1)] },
    { name: 'DoorFrMesh', primitives: [makeQuadPrim(doorFrVerts, [0, 0.25, 0.97], 1)] },
    { name: 'QtrLMesh', primitives: [makeQuadPrim(qtrLVerts, [0, 0.25, -0.97], 1)] },
    { name: 'QtrRMesh', primitives: [makeQuadPrim(qtrRVerts, [0, 0.25, 0.97], 1)] },
  ]

  const nodes = omitPaneRoles
    ? [
        { name: 'Exterior', children: [1, 2, 3, 4, 5, 6, 7] },
        { name: 'Body', mesh: 0 },
        { name: 'Glazing_A', mesh: 1 },
        { name: 'Glazing_B', mesh: 2 },
        { name: 'Glazing_C', mesh: 3 },
        { name: 'Glazing_D', mesh: 4 },
        { name: 'Glazing_E', mesh: 5 },
        { name: 'Glazing_F', mesh: 6 },
      ]
    : [
        { name: 'Exterior', children: [1, 2, 3, 4, 5, 6, 7] },
        { name: 'Body', mesh: 0 },
        { name: 'Glass_Windshield', mesh: 1, extras: { pane: 'Windshield' } },
        { name: 'Glass_Backlight', mesh: 2, extras: { pane: 'Backlight' } },
        { name: 'Door_FL', children: [8] },
        { name: 'Door_FR', children: [9] },
        { name: 'Glass_Quarter_L', mesh: 5, extras: { pane: 'Quarter_L' } },
        { name: 'Glass_Quarter_R', mesh: 6, extras: { pane: 'Quarter_R' } },
        { name: 'Glass_Door_FL', mesh: 3, extras: { pane: 'Door_FL' } },
        { name: 'Glass_Door_FR', mesh: 4, extras: { pane: 'Door_FR' } },
      ].map((n) => (keepRoles && n.extras && !keepRoles.includes(n.extras.pane) ? { name: `Glazing_${n.mesh}`, mesh: n.mesh } : n))

  const binPad = (4 - (byteOffset & 3)) & 3
  if (binPad) { chunks.push(new Uint8Array(binPad)); byteOffset += binPad }
  const binBuf = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBuf.set(c, off); off += c.byteLength }

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'BulletGlassFixture', nodes: [0] }],
    buffers: [{ byteLength: binBuf.byteLength }],
    bufferViews,
    accessors,
    materials,
    meshes,
    nodes,
  }
  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(gltf))
  const jsonPad = (4 - (jsonBytesRaw.byteLength & 3)) & 3
  const jsonLen = jsonBytesRaw.byteLength + jsonPad
  const totalLen = 12 + 8 + jsonLen + 8 + binBuf.byteLength
  const glb = new ArrayBuffer(totalLen)
  const dv = new DataView(glb)
  const u8 = new Uint8Array(glb)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, totalLen, true)
  dv.setUint32(12, jsonLen, true)
  dv.setUint32(16, 0x4e4f534a, true)
  u8.set(jsonBytesRaw, 20)
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytesRaw.byteLength + i] = 0x20
  const binStart = 20 + jsonLen
  dv.setUint32(binStart, binBuf.byteLength, true)
  dv.setUint32(binStart + 4, 0x004e4942, true)
  u8.set(binBuf, binStart + 8)
  return glb
}

function extractFnBody(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `missing WGSL function "${fnName}"`)
  const open = wgsl.indexOf('{', idx)
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
  }
  throw new Error(`unclosed function body for "${fnName}"`)
}

// ── 1. Pane glass types (package roles + forward-axis geometry fallback) ─────
const decoded = await decodeSculptedGlb(buildSculptedSixPaneGlb(), {
  materials: VALOR_DUELIST_MANIFEST.materials,
  tierKind: 'hero',
  strictRig: false,
})
const paneGeom = glassDmg.extractSculptedPaneGeometry(decoded)

for (const paneSpec of glassDmg.SCULPTED_GLASS_PANES) {
  const expectedType = paneSpec.paneId === SCULPTED_PANE_ID.WINDSHIELD ? 'laminated' : 'tempered'
  assert.equal(
    paneSpec.glassType,
    expectedType,
    `SCULPTED_GLASS_PANES[${paneSpec.name}] must declare glassType="${expectedType}" (got ${String(paneSpec.glassType)})`,
  )
  const extracted = paneGeom.byPaneId[paneSpec.paneId]
  assert.ok(extracted, `decoded sculpted car exposes pane ${paneSpec.name}`)
  assert.equal(extracted.glassType, expectedType, `extracted pane ${paneSpec.name} glassType="${expectedType}"`)
  assert.equal(extracted.glassTypeSource, 'pane-role', `extracted pane ${paneSpec.name} sourced from pane-role`)
}

// Package WITHOUT authored pane roles: derive glass type from position/normal relative to +X forward axis.
const decodedUnlabelled = await decodeSculptedGlb(buildSculptedSixPaneGlb({ omitPaneRoles: true }), {
  materials: VALOR_DUELIST_MANIFEST.materials,
  tierKind: 'hero',
  strictRig: false,
})
const unlabelledGeom = glassDmg.extractSculptedPaneGeometry(decodedUnlabelled)
assert.equal(unlabelledGeom.byPaneId[SCULPTED_PANE_ID.WINDSHIELD]?.glassType, 'laminated', 'unlabelled front pane derived as laminated')
assert.equal(unlabelledGeom.byPaneId[SCULPTED_PANE_ID.WINDSHIELD]?.glassTypeSource, 'geometry', 'unlabelled front pane reports geometry source')
for (const temperedId of [
  SCULPTED_PANE_ID.BACKLIGHT,
  SCULPTED_PANE_ID.DOOR_FL,
  SCULPTED_PANE_ID.DOOR_FR,
  SCULPTED_PANE_ID.QUARTER_L,
  SCULPTED_PANE_ID.QUARTER_R,
]) {
  assert.equal(unlabelledGeom.byPaneId[temperedId]?.glassType, 'tempered', `unlabelled paneId ${temperedId} derived as tempered`)
  assert.equal(unlabelledGeom.byPaneId[temperedId]?.glassTypeSource, 'geometry', `unlabelled paneId ${temperedId} reports geometry source`)
}
ok('pane glass types resolved from sculpted package roles and geometric forward-axis fallback')

// ── 1b. Inferred panes hide in the draw, not only in the bounds (#2266 review, blocker 3) ──
const shootRearAt = (geom, dec) => {
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: geom, originMode: 'bottom-center' }
  const y = 1.17 * cpm
  const hit = glassDmg.rayHitVehicleGlass(car, [-23.5, y, 0], [-300, y, 0], [1, 0, 0], [-1, 0, 0])
  assert.equal(hit?.paneId, SCULPTED_PANE_ID.BACKLIGHT, `rear shot reports Backlight (got ${hit?.paneName ?? 'null'})`)
  const res = glassDmg.applyVehicleBulletGlassHit(car, new VehicleDeformation().ensureVehicle(1, 0), hit, 0, null)
  return drawnGlassIndices(dec, res.glassEval)
}
await review('unlabelled package: a rear hit removes exactly the rear pane\'s glass indices from the draw', () => {
  const glassBatch = decodedUnlabelled.batches.find((b) => b.glass)
  assert.equal(glassBatch.count, 36, 'fixture: six glass quads')
  const tagged = new Set(glassBatch.partRanges.map((r) => r.paneId))
  for (const id of [1, 2, 3, 4, 5, 6]) assert.ok(tagged.has(id), `unlabelled glass draw ranges carry inferred paneId ${id} (got ${[...tagged].join(',')})`)
  const d = shootRearAt(unlabelledGeom, decodedUnlabelled)
  assert.equal(d.byPane[SCULPTED_PANE_ID.BACKLIGHT] ?? 0, 0, `shattered unlabelled Backlight draws 0 indices (got ${d.byPane[SCULPTED_PANE_ID.BACKLIGHT]})`)
  assert.equal(d.total, 30, `the other five panes stay drawn (30 of 36 indices, got ${d.total})`)
})
await review('mixed package: unlabelled panes beside an authored windscreen are tagged and hide', async () => {
  const decodedMixed = await decodeSculptedGlb(buildSculptedSixPaneGlb({ keepRoles: ['Windshield'] }), {
    materials: VALOR_DUELIST_MANIFEST.materials,
    tierKind: 'hero',
    strictRig: false,
  })
  const mixedGeom = glassDmg.extractSculptedPaneGeometry(decodedMixed)
  assert.equal(mixedGeom.byPaneId[SCULPTED_PANE_ID.WINDSHIELD]?.glassTypeSource, 'pane-role', 'authored windscreen keeps its pane-role source')
  assert.equal(mixedGeom.byPaneId[SCULPTED_PANE_ID.BACKLIGHT]?.glassTypeSource, 'geometry', 'unlabelled Backlight beside it is inferred')
  const d = shootRearAt(mixedGeom, decodedMixed)
  assert.equal(d.byPane[SCULPTED_PANE_ID.BACKLIGHT] ?? 0, 0, 'shattered inferred Backlight draws 0 indices')
  assert.equal(d.total, 30, `the other five panes stay drawn (got ${d.total})`)
})
await review('labelled package: tagging leaves its draw ranges and bounds unchanged', async () => {
  const fresh = await decodeSculptedGlb(buildSculptedSixPaneGlb(), { materials: VALOR_DUELIST_MANIFEST.materials, tierKind: 'hero', strictRig: false })
  const before = JSON.stringify(fresh.batches.map((b) => b.partRanges))
  const idxBefore = Array.from(fresh.indices)
  const geom = glassDmg.extractSculptedPaneGeometry(fresh)
  assert.equal(JSON.stringify(fresh.batches.map((b) => b.partRanges)), before, 'labelled ranges untouched')
  assert.deepEqual(Array.from(fresh.indices), idxBefore, 'labelled indices untouched')
  assert.deepEqual(geom.byPaneId[SCULPTED_PANE_ID.BACKLIGHT].minMeters, paneGeom.byPaneId[SCULPTED_PANE_ID.BACKLIGHT].minMeters, 'labelled bounds unchanged')
})

// ── 2. Headless combat check: shoot every pane type of one sculpted car ──────
{
  const dents = new VehicleDeformation()
  const CAR_ID = 42
  const carPose = {
    at: [516000, 120, 664000],
    rot: [0, 0, 0, 1],
    size: [47, 14, 20],
    front: 0,
    manifest: VALOR_DUELIST_MANIFEST,
    paneGeometry: paneGeom,
    originMode: 'bottom-center',
  }
  let carShatteredZones = 0
  let carShatteredPaneMask = 0
  const shardBursts = []
  const shatterSfx = []
  const glassImpactAudio = []
  const mockCrumbs = {
    burst(at, radius, count, colour, edge, lasts, fast, shard) {
      shardBursts.push({ at: [...at], radius, count, shard })
    },
  }
  const mockAudio = {
    glassShatter(at, intensity) {
      shatterSfx.push({ at: [...at], intensity })
    },
  }

  let activeTarget = null
  let dentCount = 0
  const tools = await createCombatTools(null, 'rgba16float', {
    combatAudio: {
      bulletImpact(mat, info) { glassImpactAudio.push({ mat, info }) },
    },
    firearmRaycast: () => {
      if (!activeTarget) return null
      return {
        pos: [...activeTarget.worldHit],
        normal: [...activeTarget.worldNormal],
        dist: 35,
        bodyId: CAR_ID,
        mirror: activeTarget.isGlass,
        hard: !activeTarget.isGlass,
        material: activeTarget.isGlass ? 11 : 12,
      }
    },
    probeVehicleGlass: (hit, origin, dir) => {
      if (typeof glassDmg.rayHitVehicleGlass !== 'function' || typeof glassDmg.applyVehicleBulletGlassHit !== 'function') {
        return null
      }
      const carState = { ...carPose, shatteredGlass: carShatteredZones, shatteredPanes: dents.get(CAR_ID)?.shatteredPanes ?? 0 }
      const glassHit = glassDmg.rayHitVehicleGlass(carState, hit.pos, origin, dir, hit.normal)
      if (!glassHit) return null
      const deform = dents.ensureVehicle(CAR_ID, 0)
      const res = glassDmg.applyVehicleBulletGlassHit(carState, deform, glassHit, carShatteredPaneMask, {
        crumbs: mockCrumbs,
        audio: mockAudio,
      })
      carShatteredZones = (carShatteredZones | res.glassEval.shatteredZoneMask) & 0x0f
      carShatteredPaneMask = res.glassEval.shatteredPaneMask
      return {
        hitWorld: glassHit.hitWorld,
        normalWorld: glassHit.normalWorld,
        glassType: res.glassType,
        shattered: res.shattered,
      }
    },
    ballisticsFire: (_cal, _from, _dir, hit, shot) => {
      // The host's contract (combat-vehicle-hits.ts): the body takes the rifle's 38/2400 dent unless the glass
      // probe already resolved this very round on a pane (#2266). Resolved after the fact, it would dent too.
      if (!hit || !activeTarget) return 0
      if (shot?.glass !== 'hit') {
        dentCount++
        dents.recordImpact(
          CAR_ID,
          { pos: carPose.at, rot: carPose.rot, cell: 0.25, born: { com: [94, 0, 40], size: [188, 56, 80] }, front: 0 },
          hit.pos,
          hit.normal,
          38,
          2400,
        )
      }
      return 0
    },
  }, { spreadEnabled: false })
  tools.select('ak47')

  const shootAt = (worldHit, worldNormal, isGlass = true) => {
    const dir = [-worldNormal[0], -worldNormal[1], -worldNormal[2]]
    const origin = [worldHit[0] - dir[0] * 35, worldHit[1] - dir[1] * 35, worldHit[2] - dir[2] * 35]
    activeTarget = { worldHit, worldNormal, isGlass }
    tools.fireRifle(origin, dir)
    tools.update(1.5, origin, dir)
  }

  const evalNow = () => {
    const d = dents.get(CAR_ID)
    return glassDmg.evaluateVehicleGlassDamage(
      {
        glassCrack: d?.glassCrack ?? null,
        bulletGlassHits: d?.bulletGlassHits ?? null,
        shatteredGlass: carShatteredZones,
        shatteredPanes: d?.shatteredPanes ?? 0,
      },
      0,
      carShatteredPaneMask,
      { paneGeometry: paneGeom },
    )
  }

  // A. Shoot rear window (Backlight, tempered).
  const blWorld = glassDmg.paneWorldCenterCells(SCULPTED_PANE_ID.BACKLIGHT, carPose)
  shootAt(blWorld, [-0.45, 0.89, 0], true)
  const afterBacklight = evalNow()
  const blPane = afterBacklight.panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.BACKLIGHT)
  assert.equal(blPane.glassType, 'tempered', 'Backlight is tempered')
  assert.equal(blPane.status, 'shattered', `tempered Backlight must shatter on bullet hit (got status=${blPane.status}, crack=${blPane.crack.toFixed(2)})`)
  assert.equal(blPane.shattered, true, 'Backlight shattered flag is true')
  assert.equal(blPane.hidden, true, 'Backlight geometry hidden on shatter')
  assert.ok(shardBursts.length >= 2 && shardBursts.every((b) => b.shard === true), 'Backlight shatter emits #2186 tumbling shards + dice')
  assert.equal(shatterSfx.length, 1, 'Backlight shatter triggers glass shatter audio once')

  // Ceramic-frit border around shattered Backlight survives in opaque batch while clear Backlight is hidden.
  const glassBatch = decoded.batches.find((b) => b.glass)
  const opaqueBatch = decoded.batches.find((b) => !b.glass && !b.cabin)
  const opaqueAfterBl = glassDmg.filterSculptedGlassRanges(opaqueBatch.partRanges, afterBacklight.hiddenMask, undefined, [], { batchGlass: false })
  assert.equal(opaqueAfterBl.reduce((s, sp) => s + sp.count, 0), opaqueBatch.count, 'opaque ceramic-frit border survives bullet shatter')
  const glassAfterBl = glassDmg.filterSculptedGlassRanges(glassBatch.partRanges, afterBacklight.hiddenMask, undefined, [], { batchGlass: true })
  assert.equal(glassAfterBl.reduce((s, sp) => s + sp.count, 0), glassBatch.count - 6, 'clear Backlight triangles skipped with zero discard')

  // Shooting the already-shattered Backlight again does NOT re-fire shards or SFX.
  const burstsBeforeRepeat = shardBursts.length
  const sfxBeforeRepeat = shatterSfx.length
  shootAt(blWorld, [-0.45, 0.89, 0], true)
  assert.equal(shardBursts.length, burstsBeforeRepeat, 're-shooting shattered Backlight emits 0 duplicate shards')
  assert.equal(shatterSfx.length, sfxBeforeRepeat, 're-shooting shattered Backlight emits 0 duplicate SFX')

  // B. Shoot left & right tempered side windows (Door_FL, Door_FR -> zones LEFT & RIGHT).
  // Each round shatters only the pane it hit (blocker 4): Quarter_L shares Door_FL's zone but stays whole.
  const flWorld = glassDmg.paneWorldCenterCells(SCULPTED_PANE_ID.DOOR_FL, carPose)
  const burstsBeforeFl = shardBursts.length
  const sfxBeforeFl = shatterSfx.length
  const prevMaskBeforeFl = carShatteredPaneMask
  shootAt(flWorld, [0, 0.25, -0.97], true)
  const afterLeft = evalNow()
  assert.equal(afterLeft.panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.DOOR_FL).status, 'shattered', 'tempered Door_FL shatters on bullet hit')
  await review('a Door_FL round leaves Quarter_L drawn and fires one burst', () => {
    const qL = afterLeft.panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.QUARTER_L)
    assert.equal(qL.status, 'intact', `Quarter_L beside a shot Door_FL stays intact (got ${qL.status})`)
    assert.equal(shatterSfx.length - sfxBeforeFl, 1, 'one shatter sound for one pane')
    assert.ok(shardBursts.length - burstsBeforeFl <= 2, `one pane's burst (shards + dice), not two (got ${shardBursts.length - burstsBeforeFl} bursts)`)
    const drawn = drawnGlassIndices(decoded, afterLeft)
    assert.equal(drawn.byPane[SCULPTED_PANE_ID.DOOR_FL] ?? 0, 0, 'Door_FL glass removed from the draw')
    assert.equal(drawn.byPane[SCULPTED_PANE_ID.QUARTER_L], 6, `Quarter_L glass still drawn (got ${drawn.byPane[SCULPTED_PANE_ID.QUARTER_L]})`)
    // The renderer's own per-frame evaluation (effects.ts: no hooks, pane bits read from the deform) sees one new pane.
    const d = dents.get(CAR_ID)
    const frame = glassDmg.evaluateVehicleGlassDamage(
      { glassCrack: d.glassCrack, shatteredGlass: 0, shatteredPanes: d.shatteredPanes ?? 0 },
      0,
      prevMaskBeforeFl,
    )
    assert.deepEqual(frame.newlyShattered.map((p) => p.pane.name), ['Door_FL'], `frame evaluation bursts Door_FL only (got ${frame.newlyShattered.map((p) => p.pane.name).join(',')})`)
  })

  const frWorld = glassDmg.paneWorldCenterCells(SCULPTED_PANE_ID.DOOR_FR, carPose)
  shootAt(frWorld, [0, 0.25, 0.97], true)
  const afterRight = evalNow()
  assert.equal(afterRight.panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.DOOR_FR).status, 'shattered', 'tempered Door_FR shatters on bullet hit')
  await review('a Door_FR round leaves Quarter_R intact', () => {
    const qR = afterRight.panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.QUARTER_R)
    assert.equal(qR.status, 'intact', `Quarter_R beside a shot Door_FR stays intact (got ${qR.status})`)
  })

  // C. Shoot laminated front windscreen (Windshield) 4 times — MUST stay intact with growing crack web!
  const wsWorld = glassDmg.paneWorldCenterCells(SCULPTED_PANE_ID.WINDSHIELD, carPose)
  const burstsBeforeWs = shardBursts.length
  const dentsBeforeWs = dentCount
  shootAt(wsWorld, [0.45, 0.89, 0], true)
  assert.equal(dentCount - dentsBeforeWs, 0, 'a windscreen round is resolved once: glass, and no body dent for the same round')
  const ws1 = evalNow().panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.WINDSHIELD)
  assert.equal(ws1.glassType, 'laminated', 'Windshield is laminated')
  assert.equal(ws1.shattered, false, 'laminated Windshield stays intact (not shattered) on bullet hit 1')
  assert.equal(ws1.hidden, false, 'laminated Windshield remains visible on bullet hit 1')
  assert.equal(ws1.status, 'cracked', 'laminated Windshield enters cracked state on bullet hit 1')
  assert.ok(ws1.crackWebCount >= 1, `laminated Windshield crackWebCount >= 1 after hit 1 (got ${ws1.crackWebCount})`)
  assert.equal(shardBursts.length, burstsBeforeWs, 'laminated Windshield hit spawns zero full-pane shatter bursts')

  shootAt([wsWorld[0], wsWorld[1] + 0.5, wsWorld[2] + 1.2], [0.45, 0.89, 0], true)
  const ws2 = evalNow().panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.WINDSHIELD)
  assert.equal(ws2.shattered, false, 'laminated Windshield stays intact on bullet hit 2')
  assert.equal(ws2.crackWebCount, 2, 'laminated Windshield crackWebCount grows to 2')
  assert.ok(ws2.crack > ws1.crack && ws2.crack < glassDmg.VEHICLE_GLASS_SHATTER_THRESHOLD, `laminated crack web grows strictly (${ws1.crack.toFixed(2)} -> ${ws2.crack.toFixed(2)} < 0.72)`)

  shootAt([wsWorld[0], wsWorld[1] - 0.4, wsWorld[2] - 1.1], [0.45, 0.89, 0], true)
  shootAt([wsWorld[0], wsWorld[1] + 0.2, wsWorld[2] - 0.3], [0.45, 0.89, 0], true)
  const ws4 = evalNow().panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.WINDSHIELD)
  assert.equal(ws4.shattered, false, 'laminated Windshield stays intact even after 4 bullet hits')
  assert.equal(ws4.crackWebCount, 4, 'laminated Windshield crackWebCount reaches 4')
  assert.ok(ws4.crack > ws2.crack && ws4.crack < glassDmg.VEHICLE_GLASS_SHATTER_THRESHOLD, `laminated crack web stays below shatter threshold (${ws4.crack.toFixed(2)} < 0.72)`)

  // Verify SculptedPose.dash.yzw packs laminated bullet hub + hitCount while preserving dash.x (gear) & 936-float ABI.
  const poseBuf = new Float32Array(SCULPTED_POSE_WORDS)
  const mockCar = {
    key: CAR_ID,
    pos: carPose.at,
    rot: carPose.rot,
    size: carPose.size,
    off: [carPose.size[0] * 0.5, 0, carPose.size[2] * 0.5],
    hide: [{ deform: dents.get(CAR_ID) }],
  }
  fillSculptedRig(poseBuf, 0, mockCar, carPose.at, decoded.rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, { carKey: CAR_ID, rpm: 3200, kmh: 45, gear: 2, throttle: 0.4 })
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 0], 3, 'SculptedPose.dash.x preserves Drive (3) gear indicator')
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3], 4, 'SculptedPose.dash.w carries laminated bullet hitCount=4')

  // D. Body-panel hit below beltline does NOT hit glass.
  const bodyHit = glassDmg.rayHitVehicleGlass(
    { ...carPose, shatteredGlass: 0 },
    [carPose.at[0], carPose.at[1] + 4.5, carPose.at[2] - 9.0],
    [carPose.at[0], carPose.at[1] + 4.5, carPose.at[2] - 35.0],
    [0, 0, 1],
    [0, 0, -1],
  )
  assert.equal(bodyHit, null, 'bullet on lower body panel returns null from rayHitVehicleGlass')

  // E. Repair clears bulletGlassHits & dash.yzw cleanly.
  dents.repairVehicle(CAR_ID)
  assert.equal(dents.get(CAR_ID).bulletGlassHits.length, 0, 'repairVehicle clears bulletGlassHits')
  fillSculptedRig(poseBuf, 0, mockCar, carPose.at, decoded.rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3], 0, 'SculptedPose.dash.w resets to 0 on repair')
  tools.destroy()
  ok('combat check: tempered panes shatter via #2186; laminated windscreen keeps glass with growing crack web')
}

// ── 2b. A parked car woken by a rifle round tests its panes along the real shot ray (#2266) ──
{
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const parked = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: paneGeom, originMode: 'bottom-center' }
  const y = 1.17 * cpm
  // The street's outer box, entered from behind: 23.5 cells back, ~10 cells short of the rear pane.
  const boxFace = [-23.5, y, 0]
  const origin = [-300, y, 0]
  assert.equal(glassDmg.rayHitVehicleGlass(parked, boxFace, undefined, [1, 0, 0], [-1, 0, 0]), null, 'precondition: the box face alone is too far from the rear pane to count')
  const seen = []
  let streetDents = 0
  const alive = {
    hitGlass: (_thing, at, n, o, d) => {
      const g = glassDmg.rayHitVehicleGlass(parked, at, o, d, n)
      seen.push(g)
      return g
    },
    hit: () => { streetDents++ },
  }
  const shot = { origin: [...origin] }
  const land = streetShotLander(alive, 'rifle', boxFace, [-1, 0, 0], [1, 0, 0], 38, 2400, shot)
  shot.origin[0] = 0 // the round is long gone when the car wakes: the street keeps its own copy
  land({ id: 7, alive: true }) // the woken body of a parked car (it had no bodyId when shot)
  assert.equal(seen[0]?.paneId, SCULPTED_PANE_ID.BACKLIGHT, `a parked car shot from behind at 1.17 m reports Backlight (got ${seen[0]?.paneName ?? 'null'})`)
  assert.equal(streetDents, 0, 'its glass hit leaves no body dent')

  // A live car's round the shooter's probe already applied is not applied again; one on steel dents once.
  seen.length = 0
  streetShotLander(alive, 'rifle', boxFace, [-1, 0, 0], [1, 0, 0], 38, 2400, { origin, glass: 'hit' })({ id: 7, alive: true })
  assert.equal(seen.length + streetDents, 0, 'a round resolved on glass by the probe: no second glass test, no dent')
  streetShotLander(alive, 'rifle', boxFace, [-1, 0, 0], [1, 0, 0], 38, 2400, { origin, glass: 'miss' })({ id: 7, alive: true })
  assert.equal(seen.length === 0 && streetDents === 1, true, 'a round the probe put on steel dents once, untested again')
  ok('parked-car rounds keep the shot ray through the wake; each round lands on glass or body once')
}

// ── 2d. Sunroof, rear-door panes and top-down hits (#2266 review, blocker 4) ──
await review('a top-down hit at [0,14,0] on a 14-cell car without measured panes is not Backlight', () => {
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [44, 14, 19], front: 0, originMode: 'bottom-center' }
  const hit = glassDmg.rayHitVehicleGlass(car, [0, 14, 0], [0, 60, 0], [0, -1, 0], [0, 1, 0])
  assert.equal(hit, null, `no measured sunroof: the roof is steel (got ${hit?.paneName ?? 'null'})`)
})
await review('authored sunroof and rear-door panes are hit test targets', () => {
  const box = (paneId, min, max, n) => ({
    paneId, glassType: 'tempered', glassTypeSource: 'pane-role', minMeters: min, maxMeters: max,
    centerMeters: min.map((v, i) => (v + max[i]) / 2), normalMeters: n, radiusMeters: 0.4, triangles: 2,
  })
  const geom = { windshieldCornersMeters: null, byPaneId: {
    [SCULPTED_PANE_ID.SUNROOF]: box(SCULPTED_PANE_ID.SUNROOF, [-0.4, 1.38, -0.35], [0.2, 1.4, 0.35], [0, 1, 0]),
    [SCULPTED_PANE_ID.DOOR_RL]: box(SCULPTED_PANE_ID.DOOR_RL, [-1.0, 0.98, -0.82], [-0.35, 1.32, -0.78], [0, 0.2, -1]),
  } }
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [10, 2, 4], front: 0, paneGeometry: geom, originMode: 'bottom-center' }
  const top = glassDmg.rayHitVehicleGlass(car, [0, 14, 0], [0, 60, 0], [0, -1, 0], [0, 1, 0])
  assert.equal(top?.paneName, 'Sunroof', `top-down hit on an authored sunroof reports Sunroof (got ${top?.paneName ?? 'null'})`)
  const rl = glassDmg.rayHitVehicleGlass(car, [-7, 11.5, -9], [-7, 11.5, -60], [0, 0, 1], [0, 0, -1])
  assert.equal(rl?.paneName, 'Door_RL', `side hit on an authored rear door reports Door_RL (got ${rl?.paneName ?? 'null'})`)
  const deform = new VehicleDeformation().ensureVehicle(3, 0)
  const res = glassDmg.applyVehicleBulletGlassHit(car, deform, rl, 0, null)
  assert.equal(res.shattered, true, 'the rear-door pane shatters')
  assert.equal(res.glassEval.shatteredPaneMask, 1 << SCULPTED_PANE_ID.DOOR_RL, 'only the rear-door pane bit is set')
  assert.equal(res.glassEval.panes.find((p) => p.pane.paneId === SCULPTED_PANE_ID.DOOR_FL).status, 'intact', 'Door_FL in the same zone stays intact')
})

// ── 2e. The hole sits at the aim point and the web keeps its first hub (#2266 review, blocker 5) ──
await review('a horizontal shot at the windscreen midpoint (y=1.17 m, z=0) lands at x=0.685 m', () => {
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: paneGeom, originMode: 'bottom-center' }
  const y = 1.17 * cpm
  const hit = glassDmg.rayHitVehicleGlass(car, [23.5, y, 0], [300, y, 0], [-1, 0, 0], [1, 0, 0])
  assert.equal(hit?.paneId, SCULPTED_PANE_ID.WINDSHIELD, `front shot reports Windshield (got ${hit?.paneName ?? 'null'})`)
  assert.ok(Math.abs(hit.localMeters[0] - 0.685) < 0.01, `hit x=${hit.localMeters[0].toFixed(3)} m, want 0.685 m (on the glass, not the padded box face)`)
  assert.ok(Math.abs(hit.localMeters[1] - 1.17) < 0.01 && Math.abs(hit.localMeters[2]) < 0.01, `hit stays on the aim line (y=${hit.localMeters[1].toFixed(3)}, z=${hit.localMeters[2].toFixed(3)})`)
})
await review('separated windscreen hits keep the first hub, past the record cap too', () => {
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: paneGeom, originMode: 'bottom-center' }
  const dents = new VehicleDeformation()
  const deform = dents.ensureVehicle(9, 0)
  const shoot = (zM) => {
    const y = 1.17 * cpm, z = zM * cpm
    const hit = glassDmg.rayHitVehicleGlass(car, [23.5, y, z], [300, y, z], [-1, 0, 0], [1, 0, 0])
    assert.equal(hit?.paneId, SCULPTED_PANE_ID.WINDSHIELD, 'windscreen hit')
    glassDmg.applyVehicleBulletGlassHit(car, deform, hit, 0, null)
    return hit
  }
  const first = shoot(-0.4)
  shoot(0.45)
  const poseBuf = new Float32Array(SCULPTED_POSE_WORDS)
  const mockCar = { key: 9, pos: car.at, rot: car.rot, size: car.size, off: [car.size[0] * 0.5, 0, car.size[2] * 0.5], hide: [{ deform }] }
  const hub = () => {
    fillSculptedRig(poseBuf, 0, mockCar, car.at, decoded.rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined)
    return [poseBuf[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 1], poseBuf[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 2], poseBuf[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3]]
  }
  const [u2, v2, n2] = hub()
  assert.equal(n2, 2, 'two holes counted')
  assert.ok(Math.abs(u2 - first.paneUv[0]) < 1e-3 && Math.abs(v2 - first.paneUv[1]) < 1e-3, `hub stays at the first hole (${first.paneUv.map((v) => v.toFixed(2))}), got (${u2.toFixed(2)}, ${v2.toFixed(2)})`)
  for (let i = 0; i < glassDmg.VEHICLE_BULLET_GLASS_SPEC.maxBulletGlassHits + 2; i++) shoot(i % 2 ? 0.3 : -0.1)
  const [u3, v3] = hub()
  assert.ok(Math.abs(u3 - first.paneUv[0]) < 1e-3 && Math.abs(v3 - first.paneUv[1]) < 1e-3, `hub survives the record cap, got (${u3.toFixed(2)}, ${v3.toFixed(2)})`)
})

// ── 2c. A shattered pane's shard burst comes from the pane the round hit, on any front axis (#2266) ──
{
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const reversed = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 1, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: paneGeom, originMode: 'bottom-center' }
  const y = 1.17 * cpm
  // front=1: the car faces -X, so its rear window sits at +X; shoot it from behind (+X, travelling -X).
  const hit = glassDmg.rayHitVehicleGlass(reversed, [23.5, y, 0], [300, y, 0], [-1, 0, 0], [1, 0, 0])
  assert.equal(hit?.paneId, SCULPTED_PANE_ID.BACKLIGHT, `front=1 rear shot reports Backlight (got ${hit?.paneName ?? 'null'})`)
  const bursts = []
  const res = glassDmg.applyVehicleBulletGlassHit(reversed, new VehicleDeformation().ensureVehicle(1, 1), hit, 0, {
    crumbs: { burst(at) { bursts.push([...at]) } },
  })
  const burstAt = res.emitResult?.origins?.[0]
  assert.ok(burstAt && burstAt[0] > 0 && Math.abs(burstAt[0] - hit.hitWorld[0]) < 6, `front=1 Backlight burst sits at the rear (+X) beside the hit (hit x=${hit.hitWorld[0].toFixed(2)}, burst x=${burstAt?.[0]?.toFixed(2)})`)
  ok('shard bursts use the same front-axis basis as the hit test')
}

// ── 3. WGSL bullet-hole & metal bare-ring hygiene + CPU-mirror contrast ──────
{
  const holeBody = extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamageGlassBulletHole')
  assert.equal((holeBody.match(/\breturn\b/g) ?? []).length, 1, 'vehicleDamageGlassBulletHole is single-exit')
  assert.equal(holeBody.includes('discard'), false, 'vehicleDamageGlassBulletHole has zero discard')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('vehicleDamageGlassBulletHole('), 'COLOR shader composes vehicleDamageGlassBulletHole')
  assert.ok(DECAL_WGSL.includes('bareMetalRing') && DECAL_WGSL.includes('bareSteel'), 'decals.ts metalSlag includes bare-metal steel ring around dark bore')

  const evalHoleLuma = (dist, hitCount) => {
    const aaWidth = 0.05
    const holeCore = 1 - smoothstep(0.36, 0.58 + aaWidth, dist)
    const rimOuter = 1.35 + clamp(hitCount - 1, 0, 5) * 0.18
    const holeRim = smoothstep(0.34, 0.56, dist) * (1 - smoothstep(rimOuter * 0.62, rimOuter + aaWidth, dist))
    const growth = clamp((hitCount - 1) * 0.28, 0, 1)
    const reach = mix(6.5, 20.0, growth)
    const radialEnv = (1 - smoothstep(reach * 0.48, reach, dist)) * smoothstep(0.42, 0.72, dist)
    const holeFrost = clamp(holeRim * 0.94 + radialEnv * 0.55 * 0.86, 0, 1)
    const glassLuma = 0.08 * (1 - holeCore * 0.92)
    const boreLuma = 0.008
    const frostLuma = 0.92 * holeFrost * 1.15 * (1 - holeCore * 0.96)
    return {
      luma: mix(glassLuma, boreLuma, holeCore) + frostLuma,
      holeCore,
      holeRim,
      reach,
    }
  }
  const coreSample = evalHoleLuma(0.0, 1)
  const collarSample = evalHoleLuma(0.75, 1)
  const intactSample = evalHoleLuma(14.0, 1)
  const michelson = (collarSample.luma - coreSample.luma) / (collarSample.luma + coreSample.luma)
  const collarRatio = collarSample.luma / intactSample.luma
  assert.ok(coreSample.luma < intactSample.luma * 0.35, `dark bullet core reads darker than intact glass (${coreSample.luma.toFixed(4)} < ${(intactSample.luma * 0.35).toFixed(4)})`)
  assert.ok(michelson >= PHOTO_MIN_HOLE_COLLAR_MICHELSON, `hole-to-collar Michelson contrast >= ${PHOTO_MIN_HOLE_COLLAR_MICHELSON} (got ${michelson.toFixed(3)})`)
  assert.ok(collarRatio >= PHOTO_MIN_COLLAR_TO_GLASS_RATIO, `collar-to-glass luminance ratio >= ${PHOTO_MIN_COLLAR_TO_GLASS_RATIO} (got ${collarRatio.toFixed(2)})`)
  assert.ok(evalHoleLuma(0.75, 3).reach > evalHoleLuma(0.75, 1).reach * 1.8, 'crack web reach grows strictly from 1 hit to 3 hits')
  ok(`WGSL single-exit bullet hole & real-photo contrast bounds (Michelson=${michelson.toFixed(3)}, collar/glass=${collarRatio.toFixed(2)})`)
}

// ── 4. Optional real Dawn WebGPU frame-contrast check (--gpu) ────────────────
if (RUN_GPU) {
  const { start } = await import('../../engine/test/kit.mjs')
  const { check, finish, page: openPage } = await start()
  try {
    const page = await openPage()
    const report = await page.evaluate(async ({ vertexStride }) => {
      const { SCULPTED_CAR_COLOR_WGSL } = await import('/page/sculpted-car-shader.ts')
      const { SCULPTED_BINDINGS } = await import('/page/vehicle-pbr-compose.ts')
      const { SCULPTED_MATERIAL_FLOATS } = await import('/page/sculpted-car-decode.ts')
      const { SCULPTED_MODEL_PARAMS_WORDS, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS } = await import('/page/sculpted-car-rig.ts')
      const { SCULPTED_CRASH_META_WORDS } = await import('/page/vehicle-damage-bridge.ts')
      const { HUSK_ENV_WORDS, LIT_WORDS } = await import('/page/husk-view.ts')
      const { GLOBALS_BYTES } = await import('/page/march.ts')
      const { LIGHTS_BYTES } = await import('/page/lights.ts')
      const { TUBE_LIGHTS_BYTES } = await import('/page/tube-lights.ts')
      const { defaultWorkbenchKnobs, packWorkbenchKnobs } = await import('/page/workbench-knobs.ts')
      const { DEPTH } = await import('/probe/gpu.ts')

      const adapter = await navigator.gpu?.requestAdapter()
      if (!adapter) return { error: 'no WebGPU adapter' }
      const device = await adapter.requestDevice()
      const cleanup = []
      try {
        device.pushErrorScope('validation')
        const mod = device.createShaderModule({ code: SCULPTED_CAR_COLOR_WGSL })
        const info = await mod.getCompilationInfo()
        const errs = info.messages.filter((m) => m.type === 'error').map((m) => `L${m.lineNum}:${m.message}`)
        if (errs.length) return { error: errs.join(' | ') }

        const mkBuf = (data, usage) => {
          const b = device.createBuffer({ size: Math.max(16, data.byteLength), usage })
          device.queue.writeBuffer(b, 0, data)
          cleanup.push(() => b.destroy())
          return b
        }

        const poseData = new Float32Array(SCULPTED_POSE_WORDS * 3)
        for (let ci = 0; ci < 3; ci++) {
          const base = ci * SCULPTED_POSE_WORDS
          for (let b = 0; b < 28; b++) {
            for (const off of [0, SCULPTED_POSE_LAYOUT.PREV_OFFSET]) {
              const m = base + off + b * 16
              poseData[m] = 1; poseData[m + 5] = 1; poseData[m + 10] = 1; poseData[m + 15] = 1
            }
          }
        }
        const hubU = 0.0
        const hubV = 42.0 * 0.82 - 36.0 * 0.57
        poseData[SCULPTED_POSE_WORDS * 1 + SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET] = 0.28
        poseData[SCULPTED_POSE_WORDS * 1 + SCULPTED_POSE_LAYOUT.DASH_OFFSET + 1] = hubU
        poseData[SCULPTED_POSE_WORDS * 1 + SCULPTED_POSE_LAYOUT.DASH_OFFSET + 2] = hubV
        poseData[SCULPTED_POSE_WORDS * 1 + SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3] = 1.0

        poseData[SCULPTED_POSE_WORDS * 2 + SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET] = 0.56
        poseData[SCULPTED_POSE_WORDS * 2 + SCULPTED_POSE_LAYOUT.DASH_OFFSET + 1] = hubU
        poseData[SCULPTED_POSE_WORDS * 2 + SCULPTED_POSE_LAYOUT.DASH_OFFSET + 2] = hubV
        poseData[SCULPTED_POSE_WORDS * 2 + SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3] = 3.0

        const poseBuf = mkBuf(poseData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const metaBuf = mkBuf(new Float32Array(SCULPTED_CRASH_META_WORDS * 3), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const fallback3d = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        cleanup.push(() => fallback3d.destroy())
        const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })

        const bgl0 = device.createBindGroupLayout({
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.KNOBS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX, texture: { viewDimension: '3d' } },
          ],
        })
        const bgl1 = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: 'cube' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          ],
        })
        const pipe = await device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1] }),
          vertex: {
            module: mod,
            entryPoint: 'vs_sculpted',
            constants: { SCULPTED_CRASH_DEFORM: 0 },
            buffers: [{
              arrayStride: vertexStride,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
                { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
                { shaderLocation: 3, offset: 28, format: 'float32x2' },
                { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
                { shaderLocation: 5, offset: 40, format: 'uint8x4' },
              ],
            }],
          },
          fragment: {
            module: mod,
            entryPoint: 'fs_sculpted_glass',
            constants: { SCULPTED_CRASH_DEFORM: 0 },
            targets: [{ format: 'rgba32float' }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater-equal' },
        })

        const litU = new Float32Array(LIT_WORDS)
        litU[0] = 2.0; litU[12] = -1.8
        litU[9] = 2.0
        litU[14] = 0.5; litU[15] = 1.0
        litU[68] = 0.9; litU[69] = 4.0; litU[70] = 0.0; litU[71] = 0.0
        litU[72] = 0.3; litU[73] = 0.9; litU[74] = 0.2; litU[75] = 1.0
        litU[76] = 1.2; litU[77] = 1.15; litU[78] = 1.05; litU[79] = 1.0
        litU[80] = 0.35; litU[81] = 0.40; litU[82] = 0.48; litU[83] = 1.0
        const litUBuf = mkBuf(litU, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const tubeBuf = mkBuf(new Float32Array(TUBE_LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const knobsBuf = mkBuf(packWorkbenchKnobs(defaultWorkbenchKnobs()), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const mpData = new Float32Array(SCULPTED_MODEL_PARAMS_WORDS)
        mpData[0] = 40; mpData[1] = 1 / 40; mpData[2] = 25
        const mpBuf = mkBuf(mpData, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const matData = new Float32Array(SCULPTED_MATERIAL_FLOATS)
        matData.set([0.06, 0.09, 0.11, 1.0], 0)
        matData.set([0.06, 0.0, 0.0, 0.06], 4)
        matData.set([0.04, 0.92, 0.0, 0.0], 12)
        matData.set([0.0, 0.0, 0.0, 1.0], 20)
        const matBuf = mkBuf(matData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const globalsBuf = mkBuf(new Float32Array(GLOBALS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const lightsBuf = mkBuf(new Float32Array(LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const shBuf = mkBuf(new Float32Array(36), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const envBuf = mkBuf(new Float32Array(HUSK_ENV_WORDS), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)

        const vtxBytes = new ArrayBuffer(6 * vertexStride)
        const vF32 = new Float32Array(vtxBytes)
        const vI16 = new Int16Array(vtxBytes)
        const vU8 = new Uint8Array(vtxBytes)
        const qVerts = [
          [0.4, 1.05, -0.5], [1.4, 1.05, -0.5], [1.4, 1.05, 0.5],
          [0.4, 1.05, -0.5], [1.4, 1.05, 0.5], [0.4, 1.05, 0.5],
        ]
        for (let vi = 0; vi < 6; vi++) {
          const bOff = vi * vertexStride, fOff = bOff >> 2, sOff = bOff >> 1
          vF32[fOff] = qVerts[vi][0]; vF32[fOff + 1] = qVerts[vi][1]; vF32[fOff + 2] = qVerts[vi][2]
          vI16[sOff + 6] = Math.round(0.5 * 32767)
          vI16[sOff + 7] = Math.round(0.866 * 32767)
          vI16[sOff + 8] = 0; vI16[sOff + 9] = 32767
          vI16[sOff + 10] = 0; vI16[sOff + 11] = 0; vI16[sOff + 12] = 32767
          vU8[bOff + 36] = 255; vU8[bOff + 37] = 255; vU8[bOff + 38] = 255; vU8[bOff + 39] = 255
          vU8[bOff + 40] = 0; vU8[bOff + 41] = 0; vU8[bOff + 42] = 0; vU8[bOff + 43] = 11
        }
        const vtxBuf = mkBuf(new Uint8Array(vtxBytes), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST)

        const tex1x1 = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex1x1 }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
        const sunTex = device.createTexture({ size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const cubeTex = device.createTexture({ size: [1, 1, 6], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        cleanup.push(() => tex1x1.destroy(), () => sunTex.destroy(), () => cubeTex.destroy())

        const bg0 = device.createBindGroup({
          layout: bgl0,
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: litUBuf } },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeBuf } },
            { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobsBuf } },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: poseBuf } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: matBuf } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearSamp },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: mpBuf } },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: metaBuf } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: fallback3d.createView({ dimension: '3d' }) },
          ],
        })
        const bg1 = device.createBindGroup({
          layout: bgl1,
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 1, resource: sunTex.createView({ dimension: '2d-array' }) },
            { binding: 2, resource: { buffer: lightsBuf } },
            { binding: 3, resource: cubeTex.createView({ dimension: 'cube' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: shBuf } },
            { binding: 6, resource: { buffer: envBuf } },
            { binding: 7, resource: tex1x1.createView() },
            { binding: 8, resource: linSamp },
          ],
        })

        const SIZE = 64
        const rowBytes = Math.ceil((SIZE * 16) / 256) * 256
        const depthTex = device.createTexture({ size: [SIZE, SIZE], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
        cleanup.push(() => depthTex.destroy())
        const texs = [0, 1, 2].map(() => {
          const t = device.createTexture({ size: [SIZE, SIZE], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
          cleanup.push(() => t.destroy())
          return t
        })
        const bufs = [0, 1, 2].map(() => {
          const b = device.createBuffer({ size: rowBytes * SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
          cleanup.push(() => b.destroy())
          return b
        })

        const enc = device.createCommandEncoder()
        for (let inst = 0; inst < 3; inst++) {
          const gp = enc.beginRenderPass({
            colorAttachments: [{ view: texs[inst].createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
            depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0.0, depthStoreOp: 'store' },
          })
          gp.setPipeline(pipe)
          gp.setBindGroup(0, bg0)
          gp.setBindGroup(1, bg1)
          gp.setVertexBuffer(0, vtxBuf)
          gp.draw(6, 1, 0, inst)
          gp.end()
          enc.copyTextureToBuffer({ texture: texs[inst] }, { buffer: bufs[inst], bytesPerRow: rowBytes }, [SIZE, SIZE])
        }
        device.queue.submit([enc.finish()])

        const read = async (b) => {
          await b.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(b.getMappedRange().slice(0))
          b.unmap()
          return copy
        }
        const [raw0, raw1, raw2] = await Promise.all(bufs.map(read))
        const err = await device.popErrorScope()
        const stride = rowBytes / 4
        const lumaAt = (arr, x, y) => {
          const o = y * stride + x * 4
          return 0.2126 * arr[o] + 0.7152 * arr[o + 1] + 0.0722 * arr[o + 2]
        }
        const stats = (arr, ref) => {
          const mid = SIZE >> 1
          const coreLuma = lumaAt(arr, mid, mid)
          let maxCollar = 0
          let changed = 0
          for (let y = 0; y < SIZE; y++) {
            for (let x = 0; x < SIZE; x++) {
              const r = Math.hypot(x - mid, y - mid)
              const l = lumaAt(arr, x, y)
              if (r >= 1.5 && r <= 6.0 && l > maxCollar) maxCollar = l
              if (ref && Math.abs(l - lumaAt(ref, x, y)) > 0.02) changed++
            }
          }
          const glassLuma = lumaAt(ref ?? arr, 4, 4)
          return { coreLuma, maxCollar, glassLuma, changed }
        }
        return {
          error: err?.message ?? null,
          s0: stats(raw0, null),
          s1: stats(raw1, raw0),
          s2: stats(raw2, raw0),
        }
      } finally {
        for (const fn of cleanup.reverse()) { try { fn() } catch { /* ignore */ } }
        device.destroy()
      }
    }, { vertexStride: SCULPTED_VERTEX_STRIDE })

    check(!report.error, `Dawn GPU compile & validation clean (${report.error ?? '0 errors'})`)
    if (!report.error) {
      const m1 = (report.s1.maxCollar - report.s1.coreLuma) / Math.max(1e-6, report.s1.maxCollar + report.s1.coreLuma)
      const ratio1 = report.s1.maxCollar / Math.max(1e-6, report.s1.glassLuma)
      check(m1 >= PHOTO_MIN_HOLE_COLLAR_MICHELSON, `GPU laminated bullet hole Michelson contrast >= ${PHOTO_MIN_HOLE_COLLAR_MICHELSON} (got ${m1.toFixed(3)})`)
      check(ratio1 >= PHOTO_MIN_COLLAR_TO_GLASS_RATIO, `GPU laminated PVB collar/glass contrast ratio >= ${PHOTO_MIN_COLLAR_TO_GLASS_RATIO} (got ${ratio1.toFixed(2)})`)
      check(report.s2.changed > report.s1.changed, `GPU 3-hit crack web covers strictly more pixels than 1-hit (${report.s1.changed} -> ${report.s2.changed})`)
    }
    await finish('vehicle-bullet-glass-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-bullet-glass-gpu', 1, 'failed')
  }
}

if (reviewFailures.length > 0) {
  console.error(`vehicle-bullet-glass: ${reviewFailures.length} review check(s) failed`)
  process.exit(1)
}
console.log('vehicle-bullet-glass ok')
