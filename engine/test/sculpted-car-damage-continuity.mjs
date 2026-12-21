// First Acceptance Milestone regression test for Wave 0 · W0.3 (#2166, Persevere-or-Pivot gate for Track B, Layer 1):
//   1. Canonical no-ABI-churn damage mapping (`engine/page/vehicle-damage-map.ts`):
//      - 6 authoritative `vehicle.rs` panels -> sculpted partIds, breakaway bone indices (20..25, 1..2),
//        and `living/mod.rs:1271` detached physical body metadata (fenders 14/15 & Grille_FRONT deform in place).
//      - 6 sculpted glass panes -> 4 durable `DeformState.glassCrack` zones.
//      - Exact round-trip precision of `glbMetersToCrashFineCell` / `crashFineCellToGlbMeters` across manifests.
//      - LOD-invariant `computeSculptedHiddenMask(damage, tierKind)` across L0–L4.
//      - Vehicle-agnostic static hygiene (zero vehicle-specific tokens).
//   2. End-to-end deterministic CPU/Wasm Layer-1 continuity proof using real `engine/page/core.wasm`,
//      `engine/page/crash-field.ts`, `engine/page/husk-street.ts`, and 5-tier `engine/page/sculpted-car-runtime.ts`:
//      - Summoned sculpted car (positive `key`) AND ambient traffic sculpted car (negative/living `key`) both
//        take a real collision impact into a solid voxel wall in `core.wasm`.
//      - `DeformState.impacts`, `glassCrack`, `cornerDamage` record cleanly via `sculptedCrashRestBox` (`looks: []`),
//        and real `buildCrashField` succeeds on `core.wasm`.
//      - `panel_health` drops and front bumper detaches onto a real physical detached body (`detached_panels` bit set,
//        `SKIN_CLIP cutKind=5` parent+child emitted, `partRanges` hides `FRONT_BUMPER` / `Grille_FRONT` on car mesh & shadow).
//      - Both cars stay on the sculpted mesh renderer (`meshDrawn === true`, zero voxel pop-back) across all damage states.
//      - Full LOD transition L0 -> L1 -> L2 -> L3 -> L4 -> L0 (including coarse opaque-glass tiers) preserves detached
//        panel, detached wheel (while keeping `HUB_*` calipers/rotors), cracked glass, and shattered glass with zero regrowth.
//      - Repair (`core.living_repair` + `VehicleDeformation.repairVehicle`) restores all panels, glass, intact counts,
//        and `meshDrawn === true`.
//      (Full Layer-2 `living()` + `models-render.ts` integration is verified alongside by `kits/test/sculpted-car-living-continuity.mjs`.)
//
//   node engine/test/sculpted-car-damage-continuity.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCrashField, VehicleDeformation } from '../page/crash-field.ts'
import { useFineCore } from '../page/fine-core.ts'
import { FINE_LOOK_PER, HERO_ALL_PARTS } from '../page/hero-limits.mjs'
import { setHuskStreet } from '../page/husk-car.ts'
import { createHuskStreet } from '../page/husk-street.ts'
import { car } from '../page/living.ts'
import {
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  sculptedPaneZone,
} from '../page/sculpted-car-decode.ts'
import {
  registerSculptedCar,
  sculptedCarFit,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import { SCULPTED_POSE_LAYOUT } from '../page/sculpted-car-rig.ts'
import { read as readTold } from '../page/told.ts'
import { PANEL_PART_MASKS, unpackPhysicalDamage } from '../page/vehicle-damage.ts'
import {
  computeSculptedHiddenMask,
  computeSculptedHiddenMaskInto,
  crashFineCellToGlbMeters,
  crashFineDeltaToGlbMeters,
  detachedWheelCornersFromFeet,
  detachedWheelsPartMask,
  glbMetersDeltaToCrashFineCell,
  glbMetersToCrashFineCell,
  isSculptedCarId,
  parseDetachedPanelSkinClip,
  resolveSculptedScaleFit,
  SCULPTED_DETACHED_BODY_CUT_KIND,
  SCULPTED_GLASS_PANES,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_GLASS_ZONE,
  SCULPTED_GLASS_ZONE_PANES,
  SCULPTED_IN_PLACE_PARTS,
  SCULPTED_PANEL_COUNT,
  SCULPTED_PANEL_INDEX,
  SCULPTED_PANELS,
  SCULPTED_WHEELS,
  sculptedCrashRestBox,
  sculptedGlassZoneForPane,
  sculptedPanelForBone,
  sculptedPanelForPartId,
  sculptedPanelSpec,
  sculptedPanesForZone,
  shatteredGlassMaskFromCracks,
} from '../page/vehicle-damage-map.ts'

const here = dirname(fileURLToPath(import.meta.url))
const ok = (msg) => console.log(`  ok   ${msg}`)

// ── 1. Canonical no-ABI-churn damage mapping & exact GLB <-> fine-cell transform ──
{
  const mapSrc = readFileSync(join(here, '../page/vehicle-damage-map.ts'), 'utf8')
  const banned = ['Valor Duelist', 'valor_duelist', 'globalThis.valor', 'VD.I', 'VLR', '37.46512555', 'vs_valor', 'fs_valor']
  for (const token of banned) {
    assert.equal(mapSrc.includes(token), false, `vehicle-damage-map.ts must remain vehicle-agnostic (found "${token}")`)
  }

  assert.equal(SCULPTED_PANEL_COUNT, 6)
  assert.equal(SCULPTED_PANELS.length, 6)
  assert.equal(SCULPTED_DETACHED_BODY_CUT_KIND, 5)
  const expectedPanelNames = ['frontBumper', 'rearBumper', 'hood', 'tailgate', 'doorL', 'doorR']
  const expectedPrimaryBones = [
    SCULPTED_BONE.PANEL_FRONT_BUMPER,
    SCULPTED_BONE.PANEL_REAR_BUMPER,
    SCULPTED_BONE.PANEL_HOOD,
    SCULPTED_BONE.PANEL_TAILGATE,
    SCULPTED_BONE.DOOR_FL,
    SCULPTED_BONE.DOOR_FR,
  ]
  for (let i = 0; i < 6; i++) {
    const p = SCULPTED_PANELS[i]
    assert.equal(p.index, i)
    assert.equal(p.name, expectedPanelNames[i])
    assert.equal(p.panelBit, 1 << i)
    assert.equal(p.partMask, PANEL_PART_MASKS[i])
    assert.equal(p.primaryBone, expectedPrimaryBones[i])
    assert.equal(p.detachedBody.skinCutKind, 5)
    assert.equal(p.detachedBody.paramPanelIndex, i)
    assert.equal(p.detachedBody.childRemoveFlag, 0)
    assert.equal(p.detachedBody.parentRemoveFlag, 1)
    assert.equal(p.detachedBody.passing, false)
    assert.equal(p.detachedBody.persistSleep, true)
    assert.equal(sculptedPanelSpec(i), p)
    for (const pid of p.partIds) assert.equal(sculptedPanelForPartId(pid), p)
    for (const b of p.boneIndices) assert.equal(sculptedPanelForBone(b), p)
  }
  assert.equal(sculptedPanelSpec(-1), null)
  assert.equal(sculptedPanelSpec(6), null)
  assert.equal(sculptedPanelForPartId(SCULPTED_PART_ID.BODY), null)
  assert.equal(sculptedPanelForPartId(SCULPTED_PART_ID.FENDER_FL), null)

  // Fenders 14/15 deform in place without extra Rust ABI slots; Grille_FRONT follows frontBumper.
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FL.partId, SCULPTED_PART_ID.FENDER_FL)
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FL.followsPanel, null)
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FR.partId, SCULPTED_PART_ID.FENDER_FR)
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FR.followsPanel, null)
  assert.equal(SCULPTED_IN_PLACE_PARTS.GRILLE_FRONT.bone, SCULPTED_BONE.PANEL_GRILLE_FRONT)
  assert.equal(SCULPTED_IN_PLACE_PARTS.GRILLE_FRONT.partId, SCULPTED_PART_ID.FRONT_BUMPER)
  assert.equal(SCULPTED_IN_PLACE_PARTS.GRILLE_FRONT.followsPanel, SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  assert.equal(sculptedPanelForBone(SCULPTED_BONE.PANEL_GRILLE_FRONT)?.index, SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  assert.equal(sculptedPanelForBone(SCULPTED_BONE.PANEL_AUX)?.index, SCULPTED_PANEL_INDEX.TAILGATE)

  // Detached wheel mask clears ONLY TIRE_* + WHEEL_*, preserving HUB_* (32..35).
  assert.equal(SCULPTED_WHEELS.length, 4)
  for (let c = 0; c < 4; c++) {
    const w = SCULPTED_WHEELS[c]
    assert.equal(detachedWheelsPartMask(1 << c), ((1 << w.tirePartId) | (1 << w.wheelPartId)) >>> 0)
    assert.ok(w.hubPartId >= 32)
  }
  // Foot-index -> canonical sculpted corner mapping works for BOTH front-first and rear-first (`car()`/`fleet.mjs`) layouts.
  const frontFirstFeet = [
    { at: [35, 3, 1] }, { at: [35, 3, 17] },
    { at: [7, 3, 1] }, { at: [7, 3, 17] },
  ]
  const rearFirstFeet = [
    { at: [7, 3, 1] }, { at: [7, 3, 17] },
    { at: [35, 3, 1] }, { at: [35, 3, 17] },
  ]
  assert.equal(detachedWheelCornersFromFeet(1 << 0, frontFirstFeet, 0), 1 << 0, 'front-first foot 0 -> FL')
  assert.equal(detachedWheelCornersFromFeet(1 << 3, frontFirstFeet, 0), 1 << 3, 'front-first foot 3 -> RR')
  assert.equal(detachedWheelCornersFromFeet(1 << 0, rearFirstFeet, 0), 1 << 2, 'rear-first foot 0 -> RL')
  assert.equal(detachedWheelCornersFromFeet(1 << 1, rearFirstFeet, 0), 1 << 3, 'rear-first foot 1 -> RR')
  assert.equal(detachedWheelCornersFromFeet(1 << 2, rearFirstFeet, 0), 1 << 0, 'rear-first foot 2 -> FL')
  assert.equal(detachedWheelCornersFromFeet(1 << 3, rearFirstFeet, 0), 1 << 1, 'rear-first foot 3 -> FR')
  // Strict opt-in check: registered manifests never leak into stock builds when activeSculpted is empty/absent (M1).
  assert.equal(isSculptedCarId('valor_duelist', []), false, 'stock activeSculpted=[] must never treat valor_duelist as sculpted')
  assert.equal(isSculptedCarId('valor_duelist', undefined), false, 'absent activeSculpted must return false')
  assert.equal(isSculptedCarId('valor_duelist', ['valor_duelist']), true, 'explicit opt-in returns true')
  // Zero-allocation computeSculptedHiddenMaskInto matches computeSculptedHiddenMask bit-for-bit.
  const scratchMask = { partMask: 0, hiddenPartMask: 0, shatteredGlass: 0, hiddenPaneMask: 0, shatteredPanes: 0, hasHidden: false, tierKind: 'hero' }
  const dmgProbe = { detached_panels: 1 << 2, detached_wheels: 1 << 3, glassCrack: [0.8, 0, 0, 0] }
  assert.deepEqual(
    computeSculptedHiddenMaskInto(dmgProbe, 'coarse', scratchMask),
    computeSculptedHiddenMask(dmgProbe, 'coarse'),
  )

  // 6 canonical sculpted glass panes -> 4 durable DeformState.glassCrack zones.
  assert.equal(SCULPTED_GLASS_PANES.length, 6)
  assert.equal(SCULPTED_GLASS_SHATTER_THRESHOLD, 0.72)
  assert.deepEqual(sculptedPanesForZone(SCULPTED_GLASS_ZONE.FRONT).map((p) => p.name), ['Windshield'])
  assert.deepEqual(sculptedPanesForZone(SCULPTED_GLASS_ZONE.REAR).map((p) => p.name), ['Backlight'])
  assert.deepEqual(sculptedPanesForZone(SCULPTED_GLASS_ZONE.LEFT).map((p) => p.name), ['Door_FL', 'Quarter_L'])
  assert.deepEqual(sculptedPanesForZone(SCULPTED_GLASS_ZONE.RIGHT).map((p) => p.name), ['Door_FR', 'Quarter_R'])
  for (const pane of SCULPTED_GLASS_PANES) {
    assert.equal(sculptedGlassZoneForPane(pane.paneId), pane.zone)
    assert.equal(sculptedPaneZone(pane.paneId), pane.zone)
    assert.ok(SCULPTED_GLASS_ZONE_PANES[pane.zone].includes(pane))
  }
  assert.equal(shatteredGlassMaskFromCracks([0.71, 0.72, 0.0, 0.99]), (1 << 1) | (1 << 3))

  // LOD-invariant computeSculptedHiddenMask across hero / traffic / coarse.
  for (const tierKind of ['hero', 'traffic', 'coarse']) {
    const intact = computeSculptedHiddenMask(null, tierKind)
    assert.equal(intact.partMask, HERO_ALL_PARTS >>> 0)
    assert.equal(intact.hiddenPartMask, 0)
    assert.equal(intact.shatteredGlass, 0)
    assert.equal(intact.hiddenPaneMask, 0)
    assert.equal(intact.hasHidden, false)

    const damaged = computeSculptedHiddenMask({
      detached_panels: (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER) | (1 << SCULPTED_PANEL_INDEX.DOOR_L),
      detached_wheels: 1 << 3,
      glassCrack: [0.85, 0.4, 0, 0],
    }, tierKind)
    assert.equal(damaged.hasHidden, true)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.FRONT_BUMPER) & 1, 0)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.DOOR_FL) & 1, 0)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.TIRE_RR) & 1, 0)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.WHEEL_RR) & 1, 0)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.BODY) & 1, 1)
    assert.equal(damaged.shatteredGlass, 1 << SCULPTED_GLASS_ZONE.FRONT)
    assert.ok((damaged.hiddenPaneMask & (1 << SCULPTED_PANE_ID.WINDSHIELD)) !== 0)
    assert.ok((damaged.hiddenPaneMask & (1 << SCULPTED_PANE_ID.DOOR_FL)) !== 0)
    assert.equal((damaged.hiddenPaneMask & (1 << SCULPTED_PANE_ID.BACKLIGHT)) !== 0, false)
  }

  // Exact GLB-meter <-> fine-cell crash-field round-trip precision across multiple vehicle manifests.
  const syntheticSecondManifest = { lengthMm: 4720, authoredLengthMeters: 4.61 }
  const cases = [
    { label: 'valor-manifest-default', fit: VALOR_DUELIST_MANIFEST, coarse: [47, 13, 21], per: FINE_LOOK_PER, low: [0, 0, 0] },
    { label: 'valor-fit-object', fit: sculptedCarFit(VALOR_DUELIST_MANIFEST), coarse: [47, 13, 21], per: 4, low: [0, 0, 0] },
    { label: 'second-manifest-offset', fit: syntheticSecondManifest, coarse: [47, 15, 20], per: 4, low: [2, 1, -1] },
    { label: 'scalar-fit-halfper', fit: 1.03125, coarse: [44, 14, 19], per: 2, low: [-1.5, 0.5, 1.25] },
  ]
  const samplePoints = [
    [0, 0, 0],
    [2.3725, 0.65, 0.0],
    [-2.15, 0.42, -0.98],
    [1.554, 0.36, 0.81],
    [-1.397, 1.28, -0.62],
  ]
  for (const c of cases) {
    const fitInfo = resolveSculptedScaleFit(c.fit)
    assert.ok(fitInfo.fit > 0 && Math.abs(fitInfo.fineCellsPerMeter - fitInfo.cellsPerMeter * 4) < 1e-12)
    const originFine = glbMetersToCrashFineCell([0, 0, 0], c.fit, c.coarse, c.per, c.low)
    assert.ok(Math.abs(originFine[0] - (c.coarse[0] * 0.5 - c.low[0]) * c.per) < 1e-12)
    assert.ok(Math.abs(originFine[1] - (-c.low[1]) * c.per) < 1e-12)
    assert.ok(Math.abs(originFine[2] - (c.coarse[2] * 0.5 - c.low[2]) * c.per) < 1e-12)
    for (const pt of samplePoints) {
      const fine = glbMetersToCrashFineCell(pt, c.fit, c.coarse, c.per, c.low)
      const back = crashFineCellToGlbMeters(fine, c.fit, c.coarse, c.per, c.low)
      for (let a = 0; a < 3; a++) {
        assert.ok(Math.abs(back[a] - pt[a]) < 1e-11, `${c.label}: point round-trip axis ${a} drifted`)
      }
      const dFine = glbMetersDeltaToCrashFineCell(pt, c.fit, c.per)
      const dBack = crashFineDeltaToGlbMeters(dFine, c.fit, c.per)
      for (let a = 0; a < 3; a++) {
        assert.ok(Math.abs(dBack[a] - pt[a]) < 1e-11, `${c.label}: delta round-trip axis ${a} drifted`)
      }
    }
  }
  assert.throws(() => glbMetersToCrashFineCell([NaN, 0, 0], 1, [44, 14, 20]), RangeError)
  assert.throws(() => crashFineCellToGlbMeters([0, 0, 0], 0, [44, 14, 20]), RangeError)
  assert.throws(() => glbMetersToCrashFineCell([0, 0, 0], 1, [0, 14, 20]), RangeError)
  assert.deepEqual(sculptedCrashRestBox([46, 14, 20]), { size: [184, 56, 80], per: 4, low: [0, 0, 0] })
  ok('canonical 6-panel/6-pane mapping, LOD-invariant hidden mask & exact GLB <-> fine-cell round-trip')
}

// ── Synthetic 5-tier sculpted GLB builder (L0 hero, L1 traffic, L2–L4 coarse with opaque glass panes) ──
function packGlb(gltfJson, binBytes) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson))
  const jsonPad = (4 - (jsonBytes.length & 3)) & 3
  const binPad = (4 - (binBytes.length & 3)) & 3
  const jsonLen = jsonBytes.length + jsonPad
  const binLen = binBytes.length + binPad
  const total = 12 + 8 + jsonLen + 8 + binLen
  const out = new ArrayBuffer(total)
  const view = new DataView(out)
  const u8 = new Uint8Array(out)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLen, true)
  view.setUint32(16, 0x4e4f534a, true)
  u8.set(jsonBytes, 20)
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.length + i] = 0x20
  const binStart = 20 + jsonLen
  view.setUint32(binStart, binLen, true)
  view.setUint32(binStart + 4, 0x004e4942, true)
  u8.set(binBytes, binStart + 8)
  return out
}

function buildContinuityGlb({
  tierLabel = 'L0',
  opaqueGlass = false,
  includeInterior = true,
  includeDoors = true,
  includeWheels = true,
  splitRotors = true,
} = {}) {
  const chunks = []
  const bufferViews = []
  let byteOffset = 0
  const pushView = (bytes) => {
    const pad = (4 - (byteOffset & 3)) & 3
    if (pad) { chunks.push(new Uint8Array(pad)); byteOffset += pad }
    const idx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength })
    chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    byteOffset += bytes.byteLength
    return idx
  }

  const posBv = pushView(new Float32Array([0, 0, 0, 0.3, 0, 0, 0, 0.3, 0]))
  const norBv = pushView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]))
  const uvBv = pushView(new Float32Array([0, 0, 1, 0, 0, 1]))
  const idxBv = pushView(new Uint16Array([0, 1, 2]))

  const accessors = [
    { bufferView: posBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: norBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: uvBv, componentType: 5126, count: 3, type: 'VEC2' },
    { bufferView: idxBv, componentType: 5123, count: 3, type: 'SCALAR' },
  ]
  const prim = (material) => ({ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material })
  const meshes = [
    { name: 'BodyMesh', primitives: [prim(0)] },
    { name: 'GlassMesh', primitives: [prim(1)] },
    { name: 'CabinMesh', primitives: [prim(2)] },
    { name: 'WheelMesh', primitives: [prim(3)] },
  ]
  const glassMat = opaqueGlass
    ? {
        name: 'CoarseOpaqueGlass',
        pbrMetallicRoughness: { baseColorFactor: [0.06, 0.08, 0.1, 1], roughnessFactor: 0.08, metallicFactor: 0.1 },
      }
    : {
        name: 'GlassPane',
        extras: { opticalRole: 'solar_glass' },
        pbrMetallicRoughness: { baseColorFactor: [0.1, 0.15, 0.2, 1], roughnessFactor: 0.05, metallicFactor: 0 },
        extensions: { KHR_materials_transmission: { transmissionFactor: 0.9 } },
      }
  const materials = [
    {
      name: 'BodyPaint',
      extras: { paint: true },
      pbrMetallicRoughness: { baseColorFactor: [0.8, 0.18, 0.12, 1], roughnessFactor: 0.2, metallicFactor: 0.7 },
    },
    glassMat,
    {
      name: 'CabinTrim',
      extras: { cabin: true },
      pbrMetallicRoughness: { baseColorFactor: [0.15, 0.15, 0.16, 1], roughnessFactor: 0.8, metallicFactor: 0 },
    },
    {
      name: 'WheelAlloy',
      pbrMetallicRoughness: { baseColorFactor: [0.6, 0.6, 0.62, 1], roughnessFactor: 0.35, metallicFactor: 0.85 },
    },
  ]

  const nodes = []
  const addNode = (n) => { const id = nodes.length; nodes.push(n); return id }

  const extChildren = [
    addNode({ name: 'Paint_BODY', mesh: 0, extras: { partId: SCULPTED_PART_ID.BODY } }),
    addNode({ name: 'Paint_FRONT_BUMPER', mesh: 0, extras: { partId: SCULPTED_PART_ID.FRONT_BUMPER } }),
    addNode({ name: 'Grille_FRONT', mesh: 0, extras: { partId: SCULPTED_PART_ID.FRONT_BUMPER, subpart: 'grille', separable: true } }),
    addNode({ name: 'Paint_REAR_BUMPER', mesh: 0, extras: { partId: SCULPTED_PART_ID.REAR_BUMPER } }),
    addNode({ name: 'Paint_HOOD', mesh: 0, extras: { partId: SCULPTED_PART_ID.HOOD } }),
    addNode({ name: 'Paint_TAILGATE', mesh: 0, extras: { partId: SCULPTED_PART_ID.TAILGATE } }),
    addNode({ name: 'Paint_FENDER_FL', mesh: 0, extras: { partId: SCULPTED_PART_ID.FENDER_FL } }),
    addNode({ name: 'Paint_FENDER_FR', mesh: 0, extras: { partId: SCULPTED_PART_ID.FENDER_FR } }),
    addNode({ name: 'Glass_Windshield', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Windshield' } }),
    addNode({ name: 'Glass_Backlight', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Backlight' } }),
    addNode({ name: 'Glass_Quarter_L', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Quarter_L' } }),
    addNode({ name: 'Glass_Quarter_R', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Quarter_R' } }),
  ]

  if (includeDoors) {
    extChildren.push(
      addNode({
        name: 'Door_FL', translation: [0.85, 0.62, -0.92],
        extras: { anim: 'DOOR_FL', partId: SCULPTED_PART_ID.DOOR_FL, openDegrees: -62 },
        children: [
          addNode({ name: 'Paint_FL', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FL } }),
          addNode({ name: 'Glass_Door_FL', mesh: 1, extras: { partId: SCULPTED_PART_ID.DOOR_FL, pane: 'Door_FL' } }),
        ],
      }),
      addNode({
        name: 'Door_FR', translation: [0.85, 0.62, 0.92],
        extras: { anim: 'DOOR_FR', partId: SCULPTED_PART_ID.DOOR_FR, openDegrees: 62 },
        children: [
          addNode({ name: 'Paint_FR', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FR } }),
          addNode({ name: 'Glass_Door_FR', mesh: 1, extras: { partId: SCULPTED_PART_ID.DOOR_FR, pane: 'Door_FR' } }),
        ],
      }),
    )
  } else {
    extChildren.push(
      addNode({ name: 'Paint_FL', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FL } }),
      addNode({ name: 'Paint_FR', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FR } }),
      addNode({ name: 'Glass_Door_FL', mesh: 1, extras: { partId: SCULPTED_PART_ID.DOOR_FL, pane: 'Door_FL' } }),
      addNode({ name: 'Glass_Door_FR', mesh: 1, extras: { partId: SCULPTED_PART_ID.DOOR_FR, pane: 'Door_FR' } }),
    )
  }

  const rootNodes = [addNode({ name: 'Exterior', children: extChildren })]

  if (includeWheels) {
    const wheelChildren = []
    const wheelDefs = [
      ['FL', [1.554, 0.36, -0.81]],
      ['FR', [1.554, 0.36, 0.81]],
      ['RL', [-1.397, 0.36, -0.81]],
      ['RR', [-1.397, 0.36, 0.81]],
    ]
    for (const [c, t] of wheelDefs) {
      const tire = addNode({ name: `${c} | Tire`, mesh: 3, extras: { role: 'tire', spins: true } })
      const rim = addNode({ name: `${c} | Forging`, mesh: 3, extras: { role: 'alloy', spins: true } })
      const brake = addNode({ name: `${c} | Brake`, mesh: 3, extras: { role: 'fixed', spins: false } })
      const fixedGroup = addNode({ name: `${c}_Fixed`, children: [brake], extras: { detachableWithWheel: false } })
      if (splitRotors) {
        const rollGroup = addNode({ name: `${c}_Roll`, children: [rim, tire], extras: { detachableWithWheel: true } })
        const rotorMesh = addNode({ name: `${c} | Rotor`, mesh: 3, extras: { role: 'rotor', spins: true, detachableWithWheel: false } })
        const rotorGroup = addNode({ name: `${c}_Rotor`, children: [rotorMesh], extras: { role: 'rotor_hub', spins: true, detachableWithWheel: false } })
        wheelChildren.push(addNode({ name: `Wheel_${c}`, translation: t, children: [rollGroup, fixedGroup, rotorGroup], extras: { corner: c } }))
      } else {
        const rollGroup = addNode({ name: `${c}_Roll`, children: [rim, tire], extras: { detachableWithWheel: true } })
        wheelChildren.push(addNode({ name: `Wheel_${c}`, translation: t, children: [rollGroup, fixedGroup], extras: { corner: c } }))
      }
    }
    rootNodes.push(addNode({ name: 'Wheels', children: wheelChildren }))
  } else {
    rootNodes.push(addNode({
      name: 'CoarseWheels',
      children: [
        addNode({ name: 'Coarse_Tire_RR', mesh: 3, extras: { partId: SCULPTED_PART_ID.TIRE_RR } }),
        addNode({ name: 'Coarse_Wheel_RR', mesh: 3, extras: { partId: SCULPTED_PART_ID.WHEEL_RR } }),
        addNode({ name: 'Coarse_Hub_RR', mesh: 3, extras: { partId: SCULPTED_PART_ID.HUB_RR } }),
      ],
    }))
  }

  if (includeInterior) {
    rootNodes.push(addNode({
      name: 'Interior',
      children: [
        addNode({ name: 'Cabin.Fixed', mesh: 2 }),
        addNode({ name: 'Cabin.Steering', translation: [0.27, 0.88, -0.4], extras: { axis: [0.93, 0.36, 0] }, mesh: 2 }),
        addNode({ name: 'Cabin.Tach', translation: [0.6, 0.88, -0.48], extras: { axis: [1, 0, 0] }, mesh: 2 }),
        addNode({ name: 'Cabin.Speed', translation: [0.6, 0.88, -0.28], extras: { axis: [1, 0, 0] }, mesh: 2 }),
        addNode({ name: 'Cabin.Pedal.Accelerator', translation: [0.8, 0.55, -0.25], extras: { axis: [0, 0, 1] }, mesh: 2 }),
        addNode({ name: 'Cabin.Pedal.Brake', translation: [0.76, 0.58, -0.4], extras: { axis: [0, 0, 1] }, mesh: 2 }),
      ],
    }))
  }

  const binBytes = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBytes.set(c, off); off += c.length }

  return packGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: `Continuity_${tierLabel}`, nodes: rootNodes }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials,
    nodes,
  }, binBytes)
}

// ── 2. Real core.wasm + crash-field + husk-street + 5-tier sculpted-car-runtime continuity proof ──
const wasmPath = join(here, '../page/core.wasm')
if (!existsSync(wasmPath)) {
  throw new Error(`Missing ${wasmPath}. Run "npm --prefix engine run core" first.`)
}
const wasmBytes = await readFile(wasmPath)
const core = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
core.fine_cells(1)
core.bodies_set_env?.(1, 0, 0)
useFineCore(core)

const MODEL_ID = 'test_layer1_continuity_5tier'
const TIER_GLBS = {
  'l0.glb': buildContinuityGlb({ tierLabel: 'L0', opaqueGlass: false, includeInterior: true, includeDoors: true, includeWheels: true, splitRotors: true }),
  'l1.glb': buildContinuityGlb({ tierLabel: 'L1', opaqueGlass: false, includeInterior: true, includeDoors: true, includeWheels: true, splitRotors: true }),
  'l2.glb': buildContinuityGlb({ tierLabel: 'L2', opaqueGlass: true, includeInterior: false, includeDoors: false, includeWheels: true, splitRotors: false }),
  'l3.glb': buildContinuityGlb({ tierLabel: 'L3', opaqueGlass: true, includeInterior: false, includeDoors: false, includeWheels: false, splitRotors: false }),
  'l4.glb': buildContinuityGlb({ tierLabel: 'L4', opaqueGlass: true, includeInterior: false, includeDoors: false, includeWheels: false, splitRotors: false }),
}

registerSculptedCar({
  ...VALOR_DUELIST_MANIFEST,
  id: MODEL_ID,
  assets: {
    near: { urls: [`sculpted/${MODEL_ID}/l0.glb`] },
    traffic: { urls: [`sculpted/${MODEL_ID}/l1.glb`] },
    coarse: [
      { urls: [`sculpted/${MODEL_ID}/l2.glb`] },
      { urls: [`sculpted/${MODEL_ID}/l3.glb`] },
      { urls: [`sculpted/${MODEL_ID}/l4.glb`] },
    ],
  },
})
assert.equal(isSculptedCarId(MODEL_ID, []), false)
assert.equal(isSculptedCarId(MODEL_ID, [MODEL_ID]), true)

if (!('GPUShaderStage' in globalThis)) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
if (!('GPUBufferUsage' in globalThis)) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
if (!('GPUTextureUsage' in globalThis)) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

const poseUploads = new Map()
const drawCalls = []
const mockDevice = {
  limits: { minStorageBufferOffsetAlignment: 256 },
  queue: {
    writeBuffer(buf, _dstOff, data, dataOff = 0, byteLen) {
      if (buf.label.startsWith('sculpted-poses-')) {
        const ab = data instanceof ArrayBuffer ? data : data.buffer
        const baseOff = data instanceof ArrayBuffer ? dataOff : data.byteOffset + dataOff
        const len = byteLen ?? (data.byteLength - dataOff)
        poseUploads.set(buf.label, new Float32Array(ab.slice(baseOff, baseOff + len)))
      }
    },
    writeTexture() {},
    onSubmittedWorkDone: () => Promise.resolve(),
  },
  createBuffer: ({ label = '', size = 4 }) => ({
    label, size,
    getMappedRange: (off = 0, len = size - off) => new ArrayBuffer(len),
    unmap() {},
    destroy() {},
  }),
  createTexture: ({ label = '', size = [1, 1], format = 'rgba8unorm', mipLevelCount = 1, dimension = '2d', usage = 0 }) => ({
    label,
    width: Array.isArray(size) ? size[0] : size.width,
    height: Array.isArray(size) ? size[1] : size.height,
    depthOrArrayLayers: Array.isArray(size) ? (size[2] ?? 1) : (size.depthOrArrayLayers ?? 1),
    format, mipLevelCount, dimension, usage,
    createView: () => ({ label: `${label}-view` }),
    destroy() {},
  }),
  createSampler: () => ({}),
  createBindGroupLayout: () => ({}),
  createPipelineLayout: () => ({}),
  createBindGroup: () => ({}),
  createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
  createRenderPipeline: (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
  createRenderPipelineAsync: async (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
  createComputePipeline: (d) => ({ label: d.label }),
  createComputePipelineAsync: async (d) => ({ label: d.label }),
}
const mockPass = {
  setPipeline() {},
  setBindGroup() {},
  setVertexBuffer() {},
  setIndexBuffer() {},
  drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
    drawCalls.push({ indexCount, instanceCount, firstIndex, baseVertex, firstInstance })
  },
  drawIndexedIndirect() {},
}

const origFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const s = String(url)
  for (const [name, buf] of Object.entries(TIER_GLBS)) {
    if (s.endsWith(`/${name}`)) return { ok: true, status: 200, arrayBuffer: async () => buf.slice(0) }
  }
  return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
}

const street = createHuskStreet(mockDevice, [MODEL_ID], {
  indirect: false,
  warmShadows: true,
  warmVelocity: false,
  sculptedCars: [MODEL_ID],
})

try {
  await street.warm('rgba16float')
  await street.loadModel(MODEL_ID, ['unused.bin'])
  setHuskStreet(street)

  // Flat runway + thick concrete crash wall in real `core.wasm`.
  const groundY = core.ground_at(820, 4080)
  const wallX = 870
  const rows = []
  for (let z = 4060; z <= 4150; z++) rows.push(740, 890, groundY, z, 2)
  for (let y = groundY + 1; y <= groundY + 26; y++) for (let z = 4060; z <= 4150; z++) rows.push(wallX, wallX + 8, y, z, 2)
  const editWords = [1, rows.length / 5, ...rows]
  new Int32Array(core.memory.buffer, core.edits_room(editWords.length), editWords.length).set(editWords)
  core.world_edit(-1)

  const specA = car([800, groundY + 2, 4074])
  const specB = car([800, groundY + 2, 4118])
  const spawnCoreVehicle = (spec) => {
    new Int32Array(core.memory.buffer, core.edits_room(spec.cells.length), spec.cells.length).set(spec.cells)
    const n = core.living_spawn(...spec.size, ...spec.low, 0)
    const id = core.living_last()
    const m = Float32Array.from([
      spec.motor.front, spec.motor.grip, spec.motor.power, spec.motor.top, spec.motor.steer,
      spec.motor.hover, spec.motor.lift, spec.motor.upright, spec.motor.turns, spec.motor.jump, spec.motor.tough,
      ...spec.motor.feet.flatMap((f) => [...f.at, f.reach, f.steers ? 1 : 0, f.drives ? 1 : 0]),
    ])
    new Float32Array(core.memory.buffer, core.edits_room(m.length), m.length).set(m)
    assert.equal(core.living_motor(id, m.length), 1)
    return { id, words: new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice() }
  }

  const spawnedA = spawnCoreVehicle(specA)
  const spawnedB = spawnCoreVehicle(specB)
  const dents = new VehicleDeformation()
  const pieces = new Map()
  const detachedPanelsById = new Map([[spawnedA.id, 0], [spawnedB.id, 0]])
  const detachedWheelsById = new Map([[spawnedA.id, 0], [spawnedB.id, 0]])
  const allStruck = []
  const allSkinClips = []
  const allBorns = []
  const specById = new Map([[spawnedA.id, specA], [spawnedB.id, specB]])

  const ingest = (words) => {
    const told = readTold(words)
    for (const b of told.born) {
      allBorns.push(b)
      const prev = pieces.get(b.id)
      const p = {
        pos: prev ? [...prev.pos] : [b.low[0] + b.com[0], b.low[1] + b.com[1], b.low[2] + b.com[2]],
        rot: prev ? [...prev.rot] : [0, 0, 0, 1],
        cell: 1,
        meshDrawn: prev?.meshDrawn ?? false,
        born: { ...b },
        deform: prev?.deform,
        lamps: [0, 0, 1, 1],
      }
      pieces.set(b.id, p)
    }
    for (const m of told.moves) {
      const p = pieces.get(m.id)
      if (p) { p.pos = [...m.pos]; p.rot = [...m.rot] }
    }
    for (const sc of told.skinClips) {
      allSkinClips.push(sc)
      const parsed = parseDetachedPanelSkinClip(sc)
      if (parsed?.role === 'parent') {
        detachedPanelsById.set(sc.childId, ((detachedPanelsById.get(sc.childId) ?? 0) | parsed.panel.panelBit) & 0x3f)
      }
    }
    for (const s of told.struck) {
      allStruck.push(s)
      for (const vid of [s.a, s.b]) {
        const spec = specById.get(vid)
        const body = pieces.get(vid)
        if (!spec || !body || s.speed < 18) continue
        const rest = sculptedCrashRestBox(spec.size, undefined, MODEL_ID)
        const st = dents.recordImpact(
          vid,
          {
            pos: [body.pos[0] - body.born.com[0], body.pos[1] - body.born.com[1], body.pos[2] - body.born.com[2]],
            rot: body.rot,
            cell: 1 / rest.per,
            born: { com: [0, 0, 0], size: rest.size },
            front: spec.motor.front,
          },
          s.at,
          s.way,
          s.speed,
          s.push,
        )
        if (st) body.deform = st
      }
    }
  }

  ingest(spawnedA.words)
  ingest(spawnedB.words)
  for (let i = 0; i < 20; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice())
  }

  const dummyBuf = mockDevice.createBuffer({ label: 'dummy', size: 256 })
  const dummyTex = mockDevice.createTexture({ label: 'dummy', size: [1, 1] })
  const poseFor = (id, asTrafficKey = false) => {
    const spec = specById.get(id)
    const body = pieces.get(id)
    const deform = dents.get(id)
    const hidden = computeSculptedHiddenMask({
      detachedPanels: detachedPanelsById.get(id) ?? 0,
      detachedWheels: detachedWheelsById.get(id) ?? 0,
      glassCrack: deform?.glassCrack,
    })
    return {
      key: asTrafficKey ? -100 - id : id,
      pos: body.pos,
      rot: body.rot,
      size: spec.size,
      hide: [body],
      lamps: body.lamps,
      off: [body.born.low[0] - spec.low[0] + body.born.com[0], body.born.low[1] - spec.low[1] + body.born.com[1], body.born.low[2] - spec.low[2] + body.born.com[2]],
      ...(hidden.partMask !== (HERO_ALL_PARTS >>> 0) ? { partMask: hidden.partMask } : {}),
      ...(hidden.shatteredGlass ? { shatteredGlass: hidden.shatteredGlass } : {}),
    }
  }

  const renderAt = (poses, cam, wheelMap) => {
    street.collectAll((id, out) => {
      if (id === MODEL_ID) for (const p of poses) out.push(p)
      return out
    }, cam, 1920, 1080)
    const prepared = street.prepare({
      width: 1920, height: 1080, format: 'rgba16float',
      view: cam, prevView: cam, prevAspect: 1920 / 1080,
      ndcJitter: [0, 0], temporal: false, writeVelocity: false, cameraCut: true,
      sun: [0.3, 0.85, 0.42, 1], sunColour: [1, 0.95, 0.9, 1], ambient: [0.2, 0.25, 0.3, 1],
      tubeLights: dummyBuf, knobs: dummyBuf,
      world: { globals: dummyBuf, sunMap: dummyTex.createView(), localLights: dummyBuf },
      wheels: wheelMap, rain: 0,
    })
    assert.equal(prepared, true)
    drawCalls.length = 0
    street.record(mockPass)
    street.recordGlass(mockPass)
    const colorIndices = drawCalls.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    assert.equal(street.castShadows({
      uniformBuffer: dummyBuf,
      stats: () => ({ sunDir: [0.3, 0.85, 0.42], snappedOrigins: [cam.eye, cam.eye], cascadeRadii: [6000, 12000], cascade0Alone: 6000 }),
    }), true)
    drawCalls.length = 0
    street.recordShadow(mockPass, 0)
    const shadowIndices = drawCalls.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    return {
      stats: street.stats(),
      colorIndices,
      shadowIndices,
      poses: poseUploads.get(`sculpted-poses-${MODEL_ID}`) ?? new Float32Array(0),
    }
  }
  const camAt = (pos, dist) => ({ eye: [pos[0] - dist, pos[1] + 6, pos[2]], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5 })
  const lodSteps = [
    { name: 'L0', level: 0, dist: 50 },
    { name: 'L1', level: 1, dist: 240 },
    { name: 'L2', level: 2, dist: 650 },
    { name: 'L3', level: 3, dist: 1800 },
    { name: 'L4', level: 4, dist: 5000 },
  ]

  const intactByLod = new Map()
  for (const step of lodSteps) {
    const res = renderAt([poseFor(spawnedA.id)], camAt(pieces.get(spawnedA.id).pos, step.dist))
    assert.equal(res.stats.byLevel[step.level], 1, `intact baseline hit ${step.name}`)
    assert.equal(pieces.get(spawnedA.id).meshDrawn, true)
    intactByLod.set(step.name, { colorIndices: res.colorIndices, shadowIndices: res.shadowIndices })
  }

  // Real wall collision in `core.wasm` for BOTH summoned car A and traffic car B.
  assert.equal(core.living_kick(spawnedA.id, 112, 0, 0), 1)
  assert.equal(core.living_kick(spawnedB.id, 112, 0, 0), 1)
  for (let i = 0; i < 65; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice())
  }

  for (const [label, id] of [['summoned', spawnedA.id], ['traffic', spawnedB.id]]) {
    assert.ok(allStruck.some((s) => s.a === id || s.b === id), `${label}: real STRUCK received`)
    const d = dents.get(id)
    assert.ok(d && d.impactCount >= 1, `${label}: DeformState impacts recorded`)
    const built = buildCrashField(d, false)
    assert.ok(built && built.dims[0] > 0, `${label}: real core.wasm buildCrashField succeeded`)
    const phys = unpackPhysicalDamage(new Uint32Array(core.memory.buffer, core.living_damage_ptr(), core.living_damage_get(id)))
    assert.equal(phys?.panel_health[SCULPTED_PANEL_INDEX.FRONT_BUMPER], 0, `${label}: panel_health[0] dropped to 0`)
    assert.ok(((phys?.detached_panels ?? 0) & 1) !== 0, `${label}: detached_panels bit 0 set`)
    const clips = allSkinClips.filter((sc) => sc.parentId === id).map(parseDetachedPanelSkinClip).filter(Boolean)
    const childClip = clips.find((c) => c.role === 'child' && c.panel.index === SCULPTED_PANEL_INDEX.FRONT_BUMPER)
    const parentClip = clips.find((c) => c.role === 'parent' && c.panel.index === SCULPTED_PANEL_INDEX.FRONT_BUMPER)
    assert.ok(childClip && parentClip, `${label}: child + parent SKIN_CLIP cutKind=5 emitted`)
    assert.ok(allBorns.some((b) => b.id === childClip.bodyId), `${label}: detached physical rigid body spawned`)
  }
  ok('real wall crash: panel_health drop, physical detached body & buildCrashField verified for summoned & traffic cars')

  // Crack/shatter glass + detach RR wheel, verify zero voxel pop-back & LOD transitions L0->L1->L2->L3->L4->L0.
  const defA = dents.get(spawnedA.id)
  defA.glassCrack[SCULPTED_GLASS_ZONE.FRONT] = 0.88
  defA.glassCrack[SCULPTED_GLASS_ZONE.REAR] = 0.42
  defA.revision++
  detachedWheelsById.set(spawnedA.id, 1 << 3)
  const wheelMap = new Map([[spawnedA.id, {
    steer: 0,
    surface: { speedKmh: 0, heat: 0, grime: 0 },
    wheels: [
      { steer: 0, roll: 0, susp: 0, heat: 0, detached: false },
      { steer: 0, roll: 0, susp: 0, heat: 0, detached: false },
      { steer: 0, roll: 0, susp: 0, heat: 0, detached: false },
      { steer: 0, roll: 0, susp: 0, heat: 0, detached: true },
    ],
  }]])

  // Render BOTH damaged cars together (summoned + traffic) and confirm meshDrawn === true.
  const bothDmg = renderAt(
    [poseFor(spawnedA.id, false), poseFor(spawnedB.id, true)],
    camAt([pieces.get(spawnedA.id).pos[0], pieces.get(spawnedA.id).pos[1], (pieces.get(spawnedA.id).pos[2] + pieces.get(spawnedB.id).pos[2]) * 0.5], 240),
    wheelMap,
  )
  assert.equal(bothDmg.stats.drawn, 2)
  assert.ok(bothDmg.stats.damaged >= 2)
  assert.equal(pieces.get(spawnedA.id).meshDrawn, true, 'summoned car meshDrawn === true while damaged')
  assert.equal(pieces.get(spawnedB.id).meshDrawn, true, 'traffic car meshDrawn === true while damaged')

  // Full LOD round-trip L0 -> L1 -> L2 -> L3 -> L4 -> L0 with zero regrowth on any tier!
  for (const step of [...lodSteps, lodSteps[0]]) {
    const base = intactByLod.get(step.name)
    const dmg = renderAt([poseFor(spawnedA.id)], camAt(pieces.get(spawnedA.id).pos, step.dist), wheelMap)
    assert.equal(dmg.stats.byLevel[step.level], 1, `damaged LOD transition hit ${step.name}`)
    assert.equal(pieces.get(spawnedA.id).meshDrawn, true)
    assert.equal(base.colorIndices - dmg.colorIndices, 15, `${step.name}: detached bumper+grille (6) + RR wheel (6) + shattered windshield (3) skipped`)
    assert.equal(base.shadowIndices - dmg.shadowIndices, step.level >= 2 ? 15 : 12, `${step.name}: shadow skipped detached geometry`)
    assert.ok(Math.abs(dmg.poses[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 0] - 0.88) < 1e-4, `${step.name}: front glassCrack kept`)
    assert.ok(Math.abs(dmg.poses[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 1] - 0.42) < 1e-4, `${step.name}: rear glassCrack kept`)
    assert.ok(dmg.poses[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0] > 0 || dmg.poses[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 1] > 0, `${step.name}: lampDamage kept`)
  }
  ok('LOD transitions L0 -> L1 -> L2 -> L3 -> L4 -> L0 preserved detached panel, wheel & glass with zero regrowth')

  // Repair via real `core.living_repair` + `VehicleDeformation.repairVehicle` restores everything cleanly.
  assert.equal(core.living_repair(spawnedA.id), 1)
  const flushN = core.bodies_flush()
  if (flushN > 0) ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), flushN).slice())
  dents.repairVehicle(spawnedA.id)
  detachedPanelsById.set(spawnedA.id, 0)
  detachedWheelsById.set(spawnedA.id, 0)
  const physRepaired = unpackPhysicalDamage(new Uint32Array(core.memory.buffer, core.living_damage_ptr(), core.living_damage_get(spawnedA.id)))
  assert.deepEqual(physRepaired?.panel_health, [1, 1, 1, 1, 1, 1])
  assert.equal(physRepaired?.detached_panels, 0)

  for (const step of lodSteps) {
    const base = intactByLod.get(step.name)
    const restored = renderAt([poseFor(spawnedA.id)], camAt(pieces.get(spawnedA.id).pos, step.dist))
    assert.equal(restored.colorIndices, base.colorIndices, `${step.name}: repair restored intact color indices`)
    assert.equal(restored.shadowIndices, base.shadowIndices, `${step.name}: repair restored intact shadow indices`)
    assert.equal(restored.poses[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 0], 0)
    assert.equal(restored.poses[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0], 0)
    assert.equal(pieces.get(spawnedA.id).meshDrawn, true)
  }
  ok('core.living_repair + repairVehicle restored all panels, glass, intact counts & meshDrawn === true')

  console.log('sculpted-car-damage-continuity ok')
} finally {
  setHuskStreet(null)
  street.unload()
  globalThis.fetch = origFetch
}
