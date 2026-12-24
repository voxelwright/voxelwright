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
//   3. Verifies WGSL single-exit `vehicleDamageGlassBulletHole`, zero `discard`, one shared damage evaluation per
//      fragment, `decals.ts` bare-metal ring on `metalSlag`, and that the photo bounds follow from their samples.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs submit gpu -- node kits/test/vehicle-bullet-glass.mjs --gpu`):
//   Draws the decoded windscreen with `vs_sculpted` + `fs_sculpted_glass` after 0, 1 and 3 real hits at one fixed
//   crash severity, measures the rendered hole with `bullet-hole-measure.mjs` against the photo bounds in
//   `vehicle-bullet-glass-photo-bounds.json`, and fails if the same frame with the bullet-hole term off still passes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createCombatTools } from '../combat/combat-tools.ts'
import { createLivingDamage } from '../vehicles/living/damage.ts'
import { createLivingSkin } from '../vehicles/living/skin.ts'
import { setHuskStreet } from '../../engine/page/husk-car.ts'
import { accumulateGlassCrack, freshDamageSnapshot, nextBulletGlass } from '../../engine/page/vehicle-damage.ts'
import { VehicleDeformation } from '../../engine/page/crash-field.ts'
import { DECAL_WGSL } from '../../engine/page/decals.ts'
import { decodeSculptedGlb, SCULPTED_PANE_ID, SCULPTED_VERTEX_STRIDE } from '../../engine/page/sculpted-car-decode.ts'
import { sculptedCarFit, VALOR_DUELIST_MANIFEST } from '../../engine/page/sculpted-car-manifest.ts'
import { streetShotLander } from '../open-world/street/street-shot.ts'
import { fillSculptedRig, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, sculptedVisiblePartRanges } from '../../engine/page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL } from '../../engine/page/sculpted-car-shader.ts'
import * as glassDmg from '../../engine/page/vehicle-damage-glass.ts'
import { extractSculptedPaneGeometry, measureSculpted } from '../../engine/page/sculpted-car-measure.ts'
import { VEHICLE_DAMAGE_WGSL } from '../../engine/page/vehicle-damage-wgsl.ts'
import { SCULPTED_PANEL_INDEX } from '../../engine/page/vehicle-damage-map.ts'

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

// Bullet-hole contrast bounds measured on openly licensed photos of a shot laminated windscreen (#2266): see
// `vehicle-bullet-glass-photo-bounds.json` (sources, hole positions, measured values) and `bullet-hole-measure.mjs`
// (the one measuring function, run on the photos and on rendered pixels alike).
const PHOTO = JSON.parse(readFileSync(new URL('./vehicle-bullet-glass-photo-bounds.json', import.meta.url), 'utf8'))
const PHOTO_MIN_HOLE_COLLAR_MICHELSON = PHOTO.bounds.minMichelson
const PHOTO_MIN_COLLAR_TO_GLASS_RATIO = PHOTO.bounds.minCollarToGlass

function buildSculptedSixPaneGlb({ omitPaneRoles = false, keepRoles = null, doorSkins = false } = {}) {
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
    // Wind each quad counter-clockwise about its normal, as exported packages do (every windscreen triangle of
    // valor_duelist, suv and saloon agrees with its normal). Wound against it, the pane drew as its back face seen
    // from outside: the shader flipped the normal, read it edge-on (Fresnel 0.94, alpha 0.99) and drew an opaque
    // grey env mirror at 0.37 instead of glass (#2266).
    const e1 = verts[1].map((v, i) => v - verts[0][i]), e2 = verts[2].map((v, i) => v - verts[0][i])
    const g = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
    const outward = g[0] * normal[0] + g[1] * normal[1] + g[2] * normal[2] > 0
    const idx = new Uint16Array(outward ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2])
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
  // Optional lower door steel below both side windows (the beltline-to-sill skin a round meets first).
  if (doorSkins) {
    meshes.push({ name: 'DoorSkinLMesh', primitives: [makeQuadPrim([[-1.2, 0.42, -0.84], [0.5, 0.42, -0.84], [0.5, 0.95, -0.84], [-1.2, 0.95, -0.84]], [0, 0, -1], 0)] })
    meshes.push({ name: 'DoorSkinRMesh', primitives: [makeQuadPrim([[-1.2, 0.42, 0.84], [0.5, 0.42, 0.84], [0.5, 0.95, 0.84], [-1.2, 0.95, 0.84]], [0, 0, 1], 0)] })
  }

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
  if (doorSkins) {
    // Each skin hangs under its door node, so it leaves with the door.
    for (const [door, mesh] of [['Door_FL', meshes.length - 2], ['Door_FR', meshes.length - 1]]) {
      const di = nodes.findIndex((n) => n.name === door)
      nodes[di] = { ...nodes[di], children: [...nodes[di].children, nodes.length] }
      nodes.push({ name: `${door}_Skin`, mesh })
    }
  }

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
const paneGeom = extractSculptedPaneGeometry(decoded)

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
const unlabelledGeom = extractSculptedPaneGeometry(decodedUnlabelled)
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

await review('pane-only tally and draw reuse spans across smaller batches', () => {
  const ranges = decoded.batches.find((b) => b.glass).partRanges
  const scratch = []
  const visible = (bits) => sculptedVisiblePartRanges(ranges, 0xffffffff, 0, true, scratch, bits)
  const rear = 1 << SCULPTED_PANE_ID.BACKLIGHT
  const tally = visible(rear).slice()
  assert.equal(tally.length, 2)
  assert.equal(visible(0).length, 1)
  const draw = visible(rear)
  assert.equal(draw.length, 2)
  for (let i = 0; i < tally.length; i++) assert.equal(draw[i], tally[i], `reuse span ${i}`)
  assert.equal(draw[0].count + draw[1].count, 30)
})

await review('four windscreen hits then a 0.281 collision agree live and on late join', () => {
  const modelId = VALOR_DUELIST_MANIFEST.id
  const size = [47, 14, 20], low = [0, 0, 0]
  const client = () => {
    const thing = { id: 1, modelId, size, low, motor: { front: 0 }, alive: true }
    const body = { pos: low, rot: [0, 0, 0, 1], born: { low, com: low, size } }
    const ls = {
      o: { piece: () => body }, looks: new Map(), origSkins: new Map(), dents: new VehicleDeformation(),
      placeOf: () => [23.5, 0, 10], crashWheels: () => [], reducedMotion: { matches: false },
    }
    Object.assign(ls, createLivingSkin(ls), createLivingDamage(ls))
    return { thing, body, ls }
  }
  const view = ({ thing, body: { deform } }) => ({
    crack: deform.glassCrack[0], hits: deform.bulletGlassHits.length, impacts: deform.impactCount,
    zones: thing.shatteredGlass, panes: thing.shatteredPaneMask,
  })
  setHuskStreet({ sculptedModels: [modelId], paneGeometryFor: () => paneGeom })
  try {
    const live = client(), late = client()
    const center = glassDmg.paneWorldCenterCells(SCULPTED_PANE_ID.WINDSHIELD, {
      at: live.ls.placeOf(), rot: live.body.rot, size, front: 0, manifest: VALOR_DUELIST_MANIFEST,
      paneGeometry: paneGeom, originMode: 'bottom-center',
    })
    let bulletGlass
    for (let i = 1; i <= 4; i++) {
      const hit = live.ls.applyBulletGlass(live.thing, center, [1, 0, 0])
      assert.equal(hit?.paneId, SCULPTED_PANE_ID.WINDSHIELD)
      bulletGlass = nextBulletGlass(bulletGlass, live.body.deform.bulletGlassHits[i - 1].paneUv)
      live.ls.reconcileDamage(live.thing, { ...freshDamageSnapshot(i), bulletGlass })
    }
    const impact = { at: [45, 10, 10], normal: [1, 0, 0], speed: 91, push: 6500 }
    const snap = { ...freshDamageSnapshot(5), bulletGlass, impacts: [impact] }
    accumulateGlassCrack(snap.glassCrack, impact.at, size, 0, impact.speed, impact.push)
    assert.equal(snap.glassCrack[0], 0.281)
    live.ls.applyDent(live.thing, impact.at, impact.normal, impact.speed, impact.push)
    const predicted = view(live)
    live.ls.reconcileDamage(live.thing, snap)
    late.ls.reconcileDamage(late.thing, snap)
    assert.deepEqual(view(live), view(late))
    assert.deepEqual(predicted, view(late))
    assert.deepEqual(view(late), { crack: 0.68, hits: 4, impacts: 1, zones: 0, panes: 0 })

    // Further collisions still add up, even while the web hides their lower severity.
    for (const c of [live, late]) {
      for (let i = 0; i < 2; i++) {
        c.ls.applyDent(c.thing, impact.at, impact.normal, impact.speed, impact.push)
        assert.equal(c.thing.shatteredPaneMask, i === 0 ? 0 : 1 << SCULPTED_PANE_ID.WINDSHIELD)
      }
      c.ls.dents.repairVehicle(c.ls.dentId(c.thing, 0))
      assert.equal(c.body.deform.frontCollisionCrack, 0)
    }
  } finally {
    setHuskStreet(null)
  }
})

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
  const mixedGeom = extractSculptedPaneGeometry(decodedMixed)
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
  const geom = extractSculptedPaneGeometry(fresh)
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

  // Verify SculptedPose.dash.yzw packs laminated bullet hub + hitCount while preserving dash.x (gear) & the pose's length.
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

await review('a rear-door pane shot through the hooks bursts shards and plays the shatter sound once', () => {
  const geom = { windshieldCornersMeters: null, byPaneId: {
    [SCULPTED_PANE_ID.DOOR_RL]: {
      paneId: SCULPTED_PANE_ID.DOOR_RL, glassType: 'tempered', glassTypeSource: 'pane-role', minMeters: [-1.0, 0.98, -0.82], maxMeters: [-0.35, 1.32, -0.78],
      centerMeters: [-0.675, 1.15, -0.8], normalMeters: [0, 0.2, -1], radiusMeters: 0.4, triangles: 2,
    },
  } }
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [10, 2, 4], front: 0, paneGeometry: geom, originMode: 'bottom-center' }
  const rl = glassDmg.rayHitVehicleGlass(car, [-7, 11.5, -9], [-7, 11.5, -60], [0, 0, 1], [0, 0, -1])
  assert.equal(rl?.paneName, 'Door_RL', `side hit reports Door_RL (got ${rl?.paneName ?? 'null'})`)
  let bursts = 0
  let sounds = 0
  const hooks = { crumbs: { burst: () => { bursts++ } }, audio: { glassShatter: () => { sounds++ } } }
  const deform = new VehicleDeformation().ensureVehicle(4, 0)
  const res = glassDmg.applyVehicleBulletGlassHit(car, deform, rl, 0, hooks)
  assert.equal(res.glassEval.newlyShattered.map((p) => p.pane.name).join(','), 'Door_RL', 'Door_RL is in newlyShattered')
  assert.equal(res.emitResult?.panesShattered, 1, `one pane burst (got ${res.emitResult?.panesShattered ?? 'no emit'})`)
  assert.ok(bursts >= 1 && sounds === 1, `shards burst and one shatter sound (bursts ${bursts}, sounds ${sounds})`)
  const again = glassDmg.applyVehicleBulletGlassHit(car, deform, rl, res.glassEval.shatteredPaneMask, hooks)
  assert.equal(again.emitResult, null, 'a second round on the broken pane bursts nothing')
  assert.equal(sounds, 1, 'no second shatter sound')
})

// ── 2f. Steel in front of a pane stops the round (#2266 review 2, blocker 2) ──
const skinned = await decodeSculptedGlb(buildSculptedSixPaneGlb({ doorSkins: true }), { materials: VALOR_DUELIST_MANIFEST.materials, tierKind: 'hero', strictRig: false })
const skinnedGeom = extractSculptedPaneGeometry(skinned)
await review('a shot entering the lower left door does not break the opposite window', () => {
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const fr = skinnedGeom.byPaneId[SCULPTED_PANE_ID.DOOR_FR].centerMeters
  const entry = [0, 0.45 * cpm, -1.0 * cpm]
  const target = fr.map((v) => v * cpm)
  const len = Math.hypot(...target.map((v, i) => v - entry[i]))
  const dir = target.map((v, i) => (v - entry[i]) / len)
  const origin = entry.map((v, i) => v - dir[i] * 40)
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: skinnedGeom, originMode: 'bottom-center' }
  assert.ok((skinnedGeom.bodyTrianglesMeters?.length ?? 0) >= 4 * 9, `door steel is extracted as body triangles (got ${(skinnedGeom.bodyTrianglesMeters?.length ?? 0) / 9})`)
  const hit = glassDmg.rayHitVehicleGlass(car, entry, origin, dir, [0, 0, -1])
  assert.equal(hit, null, `the lower door stops the round (got ${hit?.paneName ?? 'null'})`)
  // With the left door gone the same round crosses the cabin and does break the far window.
  const open = glassDmg.rayHitVehicleGlass({ ...car, detachedPanels: 1 << SCULPTED_PANEL_INDEX.DOOR_L }, entry, origin, dir, [0, 0, -1])
  assert.equal(open?.paneName, 'Door_FR', `with the left door off the round reaches Door_FR (got ${open?.paneName ?? 'null'})`)
})
await review('steel occluders still let every pane shot from outside through', () => {
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: skinnedGeom, originMode: 'bottom-center' }
  for (const [name, id] of [['Windshield', SCULPTED_PANE_ID.WINDSHIELD], ['Backlight', SCULPTED_PANE_ID.BACKLIGHT], ['Door_FL', SCULPTED_PANE_ID.DOOR_FL], ['Door_FR', SCULPTED_PANE_ID.DOOR_FR], ['Quarter_L', SCULPTED_PANE_ID.QUARTER_L], ['Quarter_R', SCULPTED_PANE_ID.QUARTER_R]]) {
    const b = skinnedGeom.byPaneId[id]
    const c = b.centerMeters.map((v) => v * cpm)
    const o = c.map((v, i) => v + b.normalMeters[i] * 60)
    const d = b.normalMeters.map((v) => -v)
    const hit = glassDmg.rayHitVehicleGlass(car, c, o, d, b.normalMeters)
    assert.equal(hit?.paneName, name, `a shot down ${name}'s normal hits ${name} (got ${hit?.paneName ?? 'null'})`)
  }
})

// ── 2g. A VLOD base package alone gives bullets the L1 panes' own triangles (#2266 review 2, blocker 1) ──
await review('a VLOD base upload fills slot pane geometry and a windscreen hit lands inside the pane', async () => {
  globalThis.GPUBufferUsage ??= { VERTEX: 0x20, INDEX: 0x10, STORAGE: 0x80 }
  globalThis.GPUTextureUsage ??= { COPY_DST: 0x02, TEXTURE_BINDING: 0x04 }
  const { createTierStorage } = await import('../../engine/page/sculpted-car-runtime/upload.ts')
  const stubBuffer = (size) => ({ size, getMappedRange: () => new ArrayBuffer(size), unmap() {}, destroy() {} })
  const device = {
    createBuffer: ({ size }) => stubBuffer(size),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
  }
  const l1 = await decodeSculptedGlb(buildSculptedSixPaneGlb(), { materials: VALOR_DUELIST_MANIFEST.materials, tierKind: 'traffic', strictRig: false })
  const vlod = {
    kind: 'vlod',
    info: { sha256: 'stub', name: 'stub', bytes: 0, geometryMs: 0, decodeMs: 0, materials: l1.info.materials, textures: 0 },
    rig: l1.rig,
    mats: l1.mats,
    materials: l1.materials,
    images: [],
    tiers: [{
      level: 1, tierKind: 'traffic', vertices: l1.info.vertices, triangles: l1.info.triangles, shadowCount: l1.shadowCount,
      counts: { exterior: 1, interior: 0, wheels: 0, glass: 1 }, batches: l1.batches, geo: l1.geo, indices: l1.indices,
    }],
  }
  const slot = { id: 'stub', manifest: VALOR_DUELIST_MANIFEST, tiers: [null, null, null, null, null], paneGeometry: null }
  await createTierStorage(device, { destroy() {} }).uploadVlodBase(slot, measureSculpted(vlod), 0, 0, 'stub.vlod')
  const ws = slot.paneGeometry?.byPaneId[SCULPTED_PANE_ID.WINDSHIELD]
  assert.ok((ws?.trianglesMeters?.length ?? 0) >= 9, `slot carries the L1 windscreen triangles (got ${ws?.trianglesMeters?.length ?? 'no pane geometry'})`)
  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: slot.paneGeometry, originMode: 'bottom-center' }
  const y = 1.17 * cpm
  const hit = glassDmg.rayHitVehicleGlass(car, [23.5, y, 0], [300, y, 0], [-1, 0, 0], [1, 0, 0])
  assert.equal(hit?.paneId, SCULPTED_PANE_ID.WINDSHIELD, `front shot reports Windshield (got ${hit?.paneName ?? 'null'})`)
  let vMin = Infinity, vMax = -Infinity
  for (let k = 0; k < ws.trianglesMeters.length; k += 3) {
    const v = glassDmg.paneUvFromLocalMeters([ws.trianglesMeters[k], ws.trianglesMeters[k + 1], ws.trianglesMeters[k + 2]], hit.zone, VALOR_DUELIST_MANIFEST)[1]
    vMin = Math.min(vMin, v); vMax = Math.max(vMax, v)
  }
  assert.ok(hit.paneUv[1] >= vMin && hit.paneUv[1] <= vMax, `hole V ${hit.paneUv[1].toFixed(2)} lies on the pane (${vMin.toFixed(2)}..${vMax.toFixed(2)})`)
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

  // The damage helpers run once per fragment and their result is shared (declaration + one call each).
  assert.equal(SCULPTED_CAR_COLOR_WGSL.split('vehicleDamageGlassBulletHole(').length - 1, 2, 'COLOR shader calls vehicleDamageGlassBulletHole once')
  assert.equal(SCULPTED_CAR_COLOR_WGSL.split('vehicleDamageGlassCrack(').length - 1, 2, 'COLOR shader calls vehicleDamageGlassCrack once')

  // The bounds in the JSON follow from its recorded samples: smallest outside-view value x margin.
  const outside = PHOTO.photos.filter((p) => p.view === 'outside').flatMap((p) => p.holes.map((h) => h.measured))
  assert.ok(outside.length >= 3 && outside.every((m) => m && m.radius >= 5), `at least 3 measured outside-view holes, each >= 5 px in radius (got ${outside.length})`)
  for (const p of PHOTO.photos) assert.ok(/^https:\/\/commons\.wikimedia\.org\//.test(p.url) && p.license && p.author, `photo ${p.file} credits its source, author and licence`)
  const minM = Math.min(...outside.map((m) => m.michelson))
  const minR = Math.min(...outside.map((m) => m.collarToGlass))
  assert.ok(Math.abs(PHOTO_MIN_HOLE_COLLAR_MICHELSON - minM * PHOTO.bounds.margin) < 2e-3, `Michelson bound ${PHOTO_MIN_HOLE_COLLAR_MICHELSON} = ${minM} x ${PHOTO.bounds.margin}`)
  assert.ok(Math.abs(PHOTO_MIN_COLLAR_TO_GLASS_RATIO - minR * PHOTO.bounds.margin) < 2e-3, `collar/glass bound ${PHOTO_MIN_COLLAR_TO_GLASS_RATIO} = ${minR} x ${PHOTO.bounds.margin}`)
  ok(`WGSL single-exit bullet hole, shared damage evaluation, photo bounds (Michelson >= ${PHOTO_MIN_HOLE_COLLAR_MICHELSON}, collar/glass >= ${PHOTO_MIN_COLLAR_TO_GLASS_RATIO})`)
}

// ── 4. Real Dawn WebGPU frame-contrast check (--gpu) ─────────────────────────
// Renders the decoded sculpted car's windscreen with `vs_sculpted` + `fs_sculpted_glass` at a fixed orthographic camera
// looking down the pane normal at the first hole, after 0, 1 and 3 real rifle hits (`applyVehicleBulletGlassHit` +
// `fillSculptedRig`), with the crash severity held at one fixed value in every frame so only the bullet term differs.
// The rendered pixels are measured by `measureBulletHole`, the same function run on the reference photos, against the
// photo bounds. Negative control: the same pose drawn with the bullet-hole term replaced by its zero result must fail.
// Modules the page imports (from the harness origin) and the exports it reads; CPU mode checks they resolve.
const GPU_IMPORTS = [
  ['page/sculpted-car-shader.ts', ['SCULPTED_CAR_COLOR_WGSL']],
  ['page/vehicle-pbr-compose.ts', ['SCULPTED_BINDINGS']],
  ['page/oracle-glb.ts', ['LIT_WORDS']],
  ['page/march/globals.ts', ['colours']],
  ['page/march/config.ts', ['GLOBALS_BYTES', 'GLOBALS_LIGHT_SUN_F32', 'GLOBALS_SKY_GAIN_F32']],
  ['page/lights.ts', ['LIGHTS_BYTES']],
  ['page/tube-lights.ts', ['TUBE_LIGHTS_BYTES']],
  ['page/workbench-knobs.ts', ['defaultWorkbenchKnobs', 'packWorkbenchKnobs']],
]
const HOLE_CALL = 'let bulletHoleMod = vehicleDamageGlassBulletHole(in, m, sculptedPose[in.car].dash, fw);'
const HOLE_OFF = 'let bulletHoleMod = VehicleGlassBulletHoleMod(0.0, 0.0, 0.0, vec2f(0.0));'
const GPU_SIZE = 256
const GPU_FIXED_CRACK = 0 // crash severity in the front zone, the same (none) in every frame: only the bullet term differs
const GPU_HALF_WIDTH_CELLS = 2.5 // ortho half-width: a 0.47-fine-unit bore is ~6 px in radius at 256 px
{
  for (const [path, names] of GPU_IMPORTS) {
    const mod = await import(`../../engine/${path}`)
    for (const n of names) assert.ok(mod[n] !== undefined, `GPU path import ${path} exports ${n}`)
  }
  assert.equal(SCULPTED_CAR_COLOR_WGSL.split(HOLE_CALL).length - 1, 1, 'negative control finds the one bullet-hole call to switch off')
  ok(`GPU path imports resolve (${GPU_IMPORTS.length} modules) and the negative-control switch applies once`)
}

if (RUN_GPU) {
  const { start } = await import('../../engine/test/kit.mjs')
  const { measureBulletHole } = await import('./bullet-hole-measure.mjs')
  const { writeSculptedModelParams, SCULPTED_MODEL_PARAMS_WORDS } = await import('../../engine/page/sculpted-car-rig.ts')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')

  const cpm = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const car = { at: [0, 0, 0], rot: [0, 0, 0, 1], size: [47, 14, 20], front: 0, manifest: VALOR_DUELIST_MANIFEST, paneGeometry: paneGeom, originMode: 'bottom-center' }
  const shotZ = [0, 0.35, -0.3]
  const shotPose = (n, key) => {
    const deform = new VehicleDeformation().ensureVehicle(key, 0)
    let first = null
    for (let i = 0; i < n; i++) {
      const y = 1.17 * cpm, z = shotZ[i] * cpm
      const hit = glassDmg.rayHitVehicleGlass(car, [23.5, y, z], [300, y, z], [-1, 0, 0], [1, 0, 0])
      assert.equal(hit?.paneId, SCULPTED_PANE_ID.WINDSHIELD, `GPU setup shot ${i} lands on the windscreen`)
      glassDmg.applyVehicleBulletGlassHit(car, deform, hit, 0, null)
      first ??= hit
    }
    const pose = new Float32Array(SCULPTED_POSE_WORDS)
    const mock = { key, pos: car.at, rot: car.rot, size: car.size, off: [car.size[0] * 0.5, 0, car.size[2] * 0.5], hide: [{ deform }] }
    fillSculptedRig(pose, 0, mock, car.at, decoded.rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined)
    pose.fill(0, SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET, SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 4)
    pose[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET] = GPU_FIXED_CRACK
    return { pose, hit: first }
  }
  const p0 = shotPose(0, 31)
  const p1 = shotPose(1, 32)
  const p3 = shotPose(3, 33)
  assert.equal(p1.pose[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3], 1, 'GPU 1-hit pose carries one hole')
  assert.equal(p3.pose[SCULPTED_POSE_LAYOUT.DASH_OFFSET + 3], 3, 'GPU 3-hit pose carries three holes')

  // The windscreen's glass triangles, unindexed, exactly as decoded.
  const glassBatch = decoded.batches.find((b) => b.glass)
  const wsRanges = glassBatch.partRanges.filter((r) => r.paneId === SCULPTED_PANE_ID.WINDSHIELD)
  const srcBytes = new Uint8Array(decoded.geo)
  const wsIdx = wsRanges.flatMap((r) => Array.from(decoded.indices.subarray(r.first, r.first + r.count)))
  assert.ok(wsIdx.length >= 3, 'decoded windscreen has glass triangles')
  const vtx = new Uint8Array(wsIdx.length * SCULPTED_VERTEX_STRIDE)
  wsIdx.forEach((vi, k) => vtx.set(srcBytes.subarray(vi * SCULPTED_VERTEX_STRIDE, (vi + 1) * SCULPTED_VERTEX_STRIDE), k * SCULPTED_VERTEX_STRIDE))
  // World positions of the first triangle (the shader's `pose * vec4(p, 1)`) give the pane normal for the camera.
  const vdv = new DataView(vtx.buffer)
  const bone = vtx[40]
  const world = (k) => {
    const q = [0, 4, 8].map((o) => vdv.getFloat32(k * SCULPTED_VERTEX_STRIDE + o, true))
    const m = p1.pose.subarray(bone * 16, bone * 16 + 16)
    return [0, 1, 2].map((r) => m[r] * q[0] + m[4 + r] * q[1] + m[8 + r] * q[2] + m[12 + r])
  }
  const [a0, a1, a2] = [world(0), world(1), world(2)]
  const sub = (x, y) => x.map((v, i) => v - y[i])
  const cross = (x, y) => [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]]
  const norm = (x) => { const l = Math.hypot(...x); return x.map((v) => v / l) }
  const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2]
  let nrm = norm(cross(sub(a1, a0), sub(a2, a0)))
  if (nrm[0] < 0) nrm = nrm.map((v) => -v) // face the shooter (+X, ahead of the car)
  const right = norm(cross([0, 1, 0], nrm))
  const up = cross(nrm, right)
  const c = p1.hit.hitWorld
  const h = GPU_HALF_WIDTH_CELLS
  const vp = new Float32Array(16)
  vp.set([right[0] / h, up[0] / h, 0, 0, right[1] / h, up[1] / h, 0, 0, right[2] / h, up[2] / h, 0, 0, -dot(c, right) / h, -dot(c, up) / h, 0.5, 1])
  const eye = c.map((v, i) => v + nrm[i] * 40)
  const mp = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), VALOR_DUELIST_MANIFEST)
  const holeRadiusPx = (0.47 / (40 * sculptedCarFit(VALOR_DUELIST_MANIFEST).fit) * cpm) / (2 * h) * GPU_SIZE
  const controlWgsl = SCULPTED_CAR_COLOR_WGSL.replace(HOLE_CALL, HOLE_OFF)
  // `--terms`: the intact pane drawn opaque, one radiance term at a time, to see what lights it (#2266).
  const SURF_RAD = 'let surfRad = (glassBody + glassRefl + glassLocal * 0.6 + beam) * litEnv.exposure;'
  const RET = 'return vec4f(rad, alpha);'
  const TERMS = process.argv.includes('--terms') ? [
    ['term-body', 'glassBody * litEnv.exposure', 'rad'], ['term-refl', 'glassRefl * litEnv.exposure', 'rad'],
    ['term-local', 'glassLocal * 0.6 * litEnv.exposure', 'rad'], ['term-alpha', '(glassBody + glassRefl + glassLocal * 0.6 + beam) * litEnv.exposure', 'vec3f(alpha)'],
    ['term-outerEnv', 'outerEnv * litEnv.exposure', 'rad'], ['term-sunOuter', '(sunOuter + sunInner) * litEnv.exposure', 'rad'],
    ['term-innerEnv', 'innerEnv * litEnv.exposure', 'rad'], ['term-lacquer', 'litEnv.lacquer * litEnv.exposure', 'rad'],
  ] : []
  for (const [, , out] of TERMS) assert.ok(SCULPTED_CAR_COLOR_WGSL.split(SURF_RAD).length === 2 && SCULPTED_CAR_COLOR_WGSL.split(RET).length === 2, `terms ${out}`)
  const termWgsl = TERMS.map(([, expr, out]) => SCULPTED_CAR_COLOR_WGSL.replace(SURF_RAD, `let surfRad = ${expr};`).replace(RET, `return vec4f(${out}, 1.0);`))

  // Light the glass the way the street does (#2266): the march's own `colours()` fills the Globals light block for a
  // clear noon (day 1, sun 1, no weather), `g.day`/`g.low`/`g.sun`/sky gain are written as `tell()` and march.ts write
  // them, and the lit uniform takes its sun colour and ambient from that block (`march.overlaySun`/`overlayAmbient`).
  // Zeroed Globals read as full night (`g.day` 0) with no sky fill; that drew intact glass at luminance 1.50.
  const { colours } = await import('../../engine/page/march/globals.ts')
  const { GLOBALS_BYTES: G_BYTES, GLOBALS_LIGHT_SUN_F32: LS, GLOBALS_SKY_GAIN_F32 } = await import('../../engine/page/march/config.ts')
  const gpuSun = norm([-0.2, 0.9, 0.8])
  const flatSun = norm([gpuSun[0], 0, gpuSun[2]])
  const gst = {
    f: new Float32Array(G_BYTES / 4), day: 1, low: 0, direct: 1, rain: 0, cloud: 0, fog: 0, roofed: 0,
    moon: { light: 0, sun: [0, 1, 0], disc: -1, fade: 0 }, air: {}, world: { options: { surveyedWalls: false } },
    sunMaps: { s: gpuSun, u: flatSun, v: cross(gpuSun, flatSun) },
  }
  colours(gst)
  gst.f.set(gpuSun, 16); gst.f[26] = gst.day; gst.f[27] = gst.low
  gst.f.set([1, 1, 1, 1], GLOBALS_SKY_GAIN_F32)
  const globalsWords = gst.f
  const sunColour = Array.from(globalsWords.subarray(LS, LS + 4))
  const ambient = [...globalsWords.subarray(LS + 4, LS + 7), 1] // w: exposure 1, as overlayAmbient
  // HuskEnv as `writeEnv(null, null, false)` writes it on a street with no probe and refraction off (min/low glass path).
  const envWords = [0, 4, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1]

  const { check, finish, page: openPage, url } = await start()
  try {
    const page = await openPage()
    await page.goto(`${url}/page/oracle-glb.ts`) // a same-origin file: the page's root-relative imports resolve against it
    const report = await page.evaluate(async (args) => {
      const { SCULPTED_BINDINGS } = await import('/page/vehicle-pbr-compose.ts')
      const { LIT_WORDS } = await import('/page/oracle-glb.ts')
      const { LIGHTS_BYTES } = await import('/page/lights.ts')
      const { TUBE_LIGHTS_BYTES } = await import('/page/tube-lights.ts')
      const { defaultWorkbenchKnobs, packWorkbenchKnobs } = await import('/page/workbench-knobs.ts')
      const S = args.size
      const adapter = await navigator.gpu?.requestAdapter()
      if (!adapter) return { error: 'no WebGPU adapter' }
      const device = await adapter.requestDevice()
      const cleanup = []
      try {
        device.pushErrorScope('validation')
        const mkBuf = (data, usage) => {
          const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage: usage | GPUBufferUsage.COPY_DST })
          device.queue.writeBuffer(b, 0, data)
          cleanup.push(() => b.destroy())
          return b
        }
        const modules = []
        for (const code of [args.wgsl, args.controlWgsl, ...args.termWgsl]) {
          const mod = device.createShaderModule({ code })
          const errs = (await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error').map((m) => `L${m.lineNum}:${m.message}`)
          if (errs.length) return { error: errs.join(' | ') }
          modules.push(mod)
        }
        const B = SCULPTED_BINDINGS
        const F = GPUShaderStage.FRAGMENT, V = GPUShaderStage.VERTEX
        const bgl0 = device.createBindGroupLayout({ entries: [
          { binding: B.UNIFORM, visibility: V | F, buffer: {} },
          { binding: B.ALBEDO_TEX, visibility: F, texture: {} },
          { binding: B.ALBEDO_SAMPLER, visibility: F, sampler: {} },
          { binding: B.TUBE_LIGHTS, visibility: F, buffer: {} },
          { binding: B.KNOBS, visibility: F, buffer: {} },
          { binding: B.NORMAL_TEX, visibility: F, texture: {} },
          { binding: B.MATERIAL_TEX, visibility: F, texture: {} },
          { binding: B.CRASH_GRID_TEX, visibility: V | F, texture: { viewDimension: '3d' } },
          { binding: B.CRASH_SAMPLER, visibility: V | F, sampler: {} },
          { binding: B.POSE_STORAGE, visibility: V | F, buffer: { type: 'read-only-storage' } },
          { binding: B.MATERIAL_STORAGE, visibility: F, buffer: { type: 'read-only-storage' } },
          { binding: B.EMISSIVE_TEX, visibility: F, texture: {} },
          { binding: B.COAT_ROUGH_TEX, visibility: F, texture: {} },
          { binding: B.SHEEN_TEX, visibility: F, texture: {} },
          { binding: B.PALETTE_SAMPLER, visibility: F, sampler: {} },
          { binding: B.MODEL_PARAMS, visibility: V | F, buffer: {} },
          { binding: B.CRASH_META_STORAGE, visibility: V | F, buffer: { type: 'read-only-storage' } },
          { binding: B.PREV_CRASH_GRID_TEX, visibility: V, texture: { viewDimension: '3d' } },
        ] })
        const bgl1 = device.createBindGroupLayout({ entries: [
          { binding: 0, visibility: F, buffer: {} },
          { binding: 1, visibility: F, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
          { binding: 2, visibility: F, buffer: {} },
          { binding: 3, visibility: F, texture: { viewDimension: 'cube' } },
          { binding: 4, visibility: F, sampler: {} },
          { binding: 5, visibility: F, buffer: {} },
          { binding: 6, visibility: F, buffer: {} },
          { binding: 7, visibility: F, texture: {} },
          { binding: 8, visibility: F, sampler: {} },
        ] })
        const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1] })
        // Premultiplied glass over a stated background, as the runtime composites its glass pass.
        const blend = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
        const pipes = await Promise.all(modules.map((module) => device.createRenderPipelineAsync({
          layout,
          vertex: { module, entryPoint: 'vs_sculpted', constants: { SCULPTED_CRASH_DEFORM: 0 }, buffers: [{ arrayStride: args.stride, attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
            { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
            { shaderLocation: 3, offset: 28, format: 'float32x2' },
            { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
            { shaderLocation: 5, offset: 40, format: 'uint8x4' },
          ] }] },
          fragment: { module, entryPoint: 'fs_sculpted_glass', constants: { SCULPTED_CRASH_DEFORM: 0 }, targets: [{ format: 'rgba16float', blend }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        })))

        const lit = new Float32Array(LIT_WORDS)
        lit.set(args.vp, 0)
        lit.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 16)
        lit.set(args.vp, 32)
        lit.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 48)
        lit.set([...args.eye, 1], 68)
        lit.set([...args.sun, 1.0], 72) // sun direction: high and to the side, not mirrored into the camera
        lit.set(args.sunColour, 76) // the march's noon sun colour (overlaySun)
        lit.set(args.ambient, 80) // the march's noon sky fill (overlayAmbient), w = exposure 1
        lit.set([-1e9, 0.35, 1.0, 0.04, 1, 1], 84) // clipBelowY and the clip/material words, as husk-street.ts writes them
        const tex1 = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex1 }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
        const tex3 = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
        const sunTex = device.createTexture({ size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: sunTex }, new Float32Array([1e9, 1e9]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 2])
        const cube = device.createTexture({ size: [1, 1, 6], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        for (let f = 0; f < 6; f++) device.queue.writeTexture({ texture: cube, origin: [0, 0, f] }, new Uint8Array([150, 165, 185, 255]), { bytesPerRow: 4 }, [1, 1, 1])
        cleanup.push(() => tex1.destroy(), () => tex3.destroy(), () => sunTex.destroy(), () => cube.destroy())
        const lin = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const near = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })
        const U = GPUBufferUsage
        const shared = {
          lit: mkBuf(lit, U.UNIFORM), tube: mkBuf(new Float32Array(TUBE_LIGHTS_BYTES / 4), U.UNIFORM),
          knobs: mkBuf(packWorkbenchKnobs(defaultWorkbenchKnobs()), U.UNIFORM), mp: mkBuf(new Float32Array(args.mp), U.UNIFORM),
          mats: mkBuf(new Float32Array(args.mats), U.STORAGE), meta: mkBuf(new Float32Array(64), U.STORAGE),
          globals: mkBuf(new Float32Array(args.globals), U.UNIFORM), lights: mkBuf(new Float32Array(LIGHTS_BYTES / 4), U.UNIFORM),
          sh: mkBuf(new Float32Array(36), U.UNIFORM), env: mkBuf(new Float32Array(args.env), U.UNIFORM),
        }
        const vtxBuf = mkBuf(new Uint8Array(args.vtx), U.VERTEX)
        const bg1 = device.createBindGroup({ layout: bgl1, entries: [
          { binding: 0, resource: { buffer: shared.globals } }, { binding: 1, resource: sunTex.createView({ dimension: '2d-array' }) },
          { binding: 2, resource: { buffer: shared.lights } }, { binding: 3, resource: cube.createView({ dimension: 'cube' }) },
          { binding: 4, resource: lin }, { binding: 5, resource: { buffer: shared.sh } }, { binding: 6, resource: { buffer: shared.env } },
          { binding: 7, resource: tex1.createView() }, { binding: 8, resource: lin },
        ] })
        const bg0For = (poseBuf) => device.createBindGroup({ layout: bgl0, entries: [
          { binding: B.UNIFORM, resource: { buffer: shared.lit } }, { binding: B.ALBEDO_TEX, resource: tex1.createView() },
          { binding: B.ALBEDO_SAMPLER, resource: lin }, { binding: B.TUBE_LIGHTS, resource: { buffer: shared.tube } },
          { binding: B.KNOBS, resource: { buffer: shared.knobs } }, { binding: B.NORMAL_TEX, resource: tex1.createView() },
          { binding: B.MATERIAL_TEX, resource: tex1.createView() }, { binding: B.CRASH_GRID_TEX, resource: tex3.createView({ dimension: '3d' }) },
          { binding: B.CRASH_SAMPLER, resource: lin }, { binding: B.POSE_STORAGE, resource: { buffer: poseBuf } },
          { binding: B.MATERIAL_STORAGE, resource: { buffer: shared.mats } }, { binding: B.EMISSIVE_TEX, resource: tex1.createView() },
          { binding: B.COAT_ROUGH_TEX, resource: tex1.createView() }, { binding: B.SHEEN_TEX, resource: tex1.createView() },
          { binding: B.PALETTE_SAMPLER, resource: near }, { binding: B.MODEL_PARAMS, resource: { buffer: shared.mp } },
          { binding: B.CRASH_META_STORAGE, resource: { buffer: shared.meta } }, { binding: B.PREV_CRASH_GRID_TEX, resource: tex3.createView({ dimension: '3d' }) },
        ] })
        // Frames: intact, 1 hit, 3 hits, and the 1-hit pose with the bullet term switched off.
        const frames = [[args.poses[0], 0], [args.poses[1], 0], [args.poses[2], 0], [args.poses[1], 1], ...args.termWgsl.map((_, i) => [args.poses[0], 2 + i])]
        const rowBytes = S * 8
        const enc = device.createCommandEncoder()
        const outs = frames.map(([pose, pipeIdx]) => {
          const t = device.createTexture({ size: [S, S], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
          const rb = device.createBuffer({ size: rowBytes * S, usage: U.COPY_DST | U.MAP_READ })
          cleanup.push(() => t.destroy(), () => rb.destroy())
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: args.background }] })
          pass.setPipeline(pipes[pipeIdx])
          pass.setBindGroup(0, bg0For(mkBuf(new Float32Array(pose), U.STORAGE)))
          pass.setBindGroup(1, bg1)
          pass.setVertexBuffer(0, vtxBuf)
          pass.draw(args.vertexCount, 1, 0, 0)
          pass.end()
          enc.copyTextureToBuffer({ texture: t }, { buffer: rb, bytesPerRow: rowBytes }, [S, S])
          return rb
        })
        device.queue.submit([enc.finish()])
        const half = (h) => {
          const e = (h >> 10) & 31, f = h & 1023, sgn = h >> 15 ? -1 : 1
          return sgn * (e === 0 ? f * 2 ** -24 : e === 31 ? (f ? NaN : Infinity) : (1 + f / 1024) * 2 ** (e - 15))
        }
        const rgb = []
        for (const rb of outs) {
          await rb.mapAsync(GPUMapMode.READ)
          const h16 = new Uint16Array(rb.getMappedRange().slice(0))
          rb.unmap()
          const out = new Array(S * S * 3)
          for (let i = 0; i < S * S; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = half(h16[i * 4 + k])
          rgb.push(out)
        }
        const err = await device.popErrorScope()
        return { error: err?.message ?? null, rgb }
      } finally {
        for (const fn of cleanup.reverse()) { try { fn() } catch { /* ignore */ } }
        device.destroy()
      }
    }, {
      size: GPU_SIZE, stride: SCULPTED_VERTEX_STRIDE, vertexCount: wsIdx.length,
      wgsl: SCULPTED_CAR_COLOR_WGSL, controlWgsl, termWgsl,
      vtx: Array.from(vtx), mats: Array.from(decoded.mats), mp: Array.from(mp),
      vp: Array.from(vp), eye, sun: gpuSun, sunColour, ambient, globals: Array.from(globalsWords), env: envWords,
      poses: [p0, p1, p3].map((p) => Array.from(p.pose)),
      background: { r: 0.03, g: 0.03, b: 0.03, a: 1 }, // a dark cabin seen through the glass
    })

    check(!report.error, `Dawn GPU compile & validation clean, both shader variants (${report.error ?? '0 errors'})`)
    if (!report.error) {
      const [f0, f1, f3, fOff, ...fTerms] = report.rgb
      TERMS.forEach(([name], i) => { const o = (GPU_SIZE / 2 * GPU_SIZE + GPU_SIZE / 2) * 3; console.log(`  ${name}: rgb=${[0, 1, 2].map((k) => fTerms[i][o + k].toFixed(4)).join('/')}`) })
      const lumaOf = (f) => (x, y) => { const o = (y * GPU_SIZE + x) * 3; return 0.2126 * f[o] + 0.7152 * f[o + 1] + 0.0722 * f[o + 2] }
      const mid = GPU_SIZE / 2
      const search = Math.max(4, holeRadiusPx * 3)
      // Keep the frames to look at: sRGB PNGs (or PPMs when ImageMagick is missing), outside the job's temp dir.
      const dir = process.env.VW_BULLET_GLASS_FRAMES ?? join(homedir(), '.cache', 'vw-bullet-glass-gpu')
      mkdirSync(dir, { recursive: true })
      for (const [name, f] of [['intact', f0], ['hit1', f1], ['hit3', f3], ['hit1-term-off', fOff]]) {
        const enc8 = (v) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)))
        const ppm = Buffer.concat([Buffer.from(`P6 ${GPU_SIZE} ${GPU_SIZE} 255\n`), Buffer.from(f.map(enc8))])
        const ppmPath = join(dir, `${name}.ppm`)
        writeFileSync(ppmPath, ppm)
        try { execFileSync('magick', [ppmPath, join(dir, `${name}.png`)]) } catch { /* the PPM stays */ }
      }
      console.log(`  frames in ${dir}`)
      // Intact glass must be lit, not black or blown out, or any ratio against it means nothing.
      const intactMid = lumaOf(f0)(mid, mid)
      console.log(`  light: sunColour=${sunColour.map((v) => v.toFixed(3))} ambient=${ambient.map((v) => v.toFixed(3))}; intact rgb at centre=${[0, 1, 2].map((k) => f0[(mid * GPU_SIZE + mid) * 3 + k].toFixed(4))}`)
      check(intactMid > 0.005 && intactMid < 0.6, `intact windscreen at the hole centre has a sane linear luminance (0.005..0.6, got ${intactMid.toFixed(4)})`)
      const m1 = measureBulletHole(lumaOf(f1), GPU_SIZE, GPU_SIZE, mid, mid, search)
      check(m1 && m1.radius > holeRadiusPx * 0.5 && m1.radius < holeRadiusPx * 2, `GPU 1-hit bore found near the projected hit (R=${m1?.radius.toFixed(1)} px, expected ~${holeRadiusPx.toFixed(1)} px)`)
      if (m1) {
        console.log(`  GPU 1 hit: core=${m1.core.toFixed(4)} collar=${m1.collar.toFixed(4)} glass=${m1.glass.toFixed(4)}`)
        check(m1.michelson >= PHOTO_MIN_HOLE_COLLAR_MICHELSON, `GPU bullet hole Michelson >= ${PHOTO_MIN_HOLE_COLLAR_MICHELSON} (photo bound; got ${m1.michelson.toFixed(3)})`)
        check(m1.collarToGlass >= PHOTO_MIN_COLLAR_TO_GLASS_RATIO, `GPU collar/glass >= ${PHOTO_MIN_COLLAR_TO_GLASS_RATIO} (photo bound; got ${m1.collarToGlass.toFixed(2)})`)
      }
      const mOff = measureBulletHole(lumaOf(fOff), GPU_SIZE, GPU_SIZE, mid, mid, search)
      const offPasses = !!mOff && mOff.michelson >= PHOTO_MIN_HOLE_COLLAR_MICHELSON && mOff.collarToGlass >= PHOTO_MIN_COLLAR_TO_GLASS_RATIO
      check(!offPasses, `negative control: with the bullet-hole term off the same frame fails the photo bounds (Michelson ${mOff?.michelson.toFixed(3) ?? 'n/a'}, collar/glass ${mOff?.collarToGlass.toFixed(2) ?? 'n/a'})`)
      // Web growth with crash severity fixed: more pixels differ from the intact frame after 3 hits than after 1.
      const changed = (f) => { let n = 0; for (let y = 0; y < GPU_SIZE; y++) for (let x = 0; x < GPU_SIZE; x++) if (Math.abs(lumaOf(f)(x, y) - lumaOf(f0)(x, y)) > 0.01) n++; return n }
      const c1 = changed(f1), c3 = changed(f3)
      check(c3 > c1 && c1 > 0, `GPU 3-hit web covers more pixels than 1-hit at a fixed crash severity ${GPU_FIXED_CRACK} (${c1} -> ${c3})`)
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
