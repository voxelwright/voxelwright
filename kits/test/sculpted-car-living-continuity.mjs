// Layer-2 integration regression test for Wave 0 · W0.3 (#2166, Persevere-or-Pivot gate for Track B):
// Proves end-to-end with real `engine/page/core.wasm`, `kits/vehicles/living/controller.ts` (`heard`, `damage`, `skin`),
// `kits/open-world/street/models-render.ts`, `engine/page/husk-street.ts`, and 5-tier `sculpted-car-runtime.ts`
// that BOTH summoned and ambient traffic sculpted cars with `looks: []` record impacts, detach panels onto physical
// bodies, keep `Piece.meshDrawn === true` across all damage states & LOD transitions L0->L1->L2->L3->L4->L0,
// reconcile durable damage snapshots, and restore cleanly on repair.
//
//   node kits/test/sculpted-car-living-continuity.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCrashField } from '../../engine/page/crash-field.ts'
import { useFineCore } from '../../engine/page/fine-core.ts'
import { FINE_LOOK_PER, HERO_ALL_PARTS } from '../../engine/page/hero-limits.mjs'
import { setHuskStreet } from '../../engine/page/husk-car.ts'
import { createHuskStreet } from '../../engine/page/husk-street.ts'
import { car, controlsOf } from '../../engine/page/living.ts'
import {
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  sculptedPaneZone,
} from '../../engine/page/sculpted-car-decode.ts'
import {
  registerSculptedCar,
  sculptedCarFit,
  VALOR_DUELIST_MANIFEST,
} from '../../engine/page/sculpted-car-manifest.ts'
import { SCULPTED_POSE_LAYOUT } from '../../engine/page/sculpted-car-rig.ts'
import { things as makeThings } from '../../engine/page/things.ts'
import { read as readTold } from '../../engine/page/told.ts'
import {
  damageOf,
  freshDamageSnapshot,
  PANEL_PART_MASKS,
  unpackPhysicalDamage,
} from '../../engine/page/vehicle-damage.ts'
import {
  computeSculptedHiddenMask,
  crashFineCellToGlbMeters,
  crashFineDeltaToGlbMeters,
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
} from '../../engine/page/vehicle-damage-map.ts'
import { living } from '../vehicles/living/controller.ts'
import { createModelsRender } from '../open-world/street/models-render.ts'
import { VehicleTable } from '../open-world/street/vehicles.ts'

const here = dirname(fileURLToPath(import.meta.url))
const ok = (msg) => console.log(`  ok   ${msg}`)

// Minimal headless browser shims so `living()` runs cleanly in pure Node.
if (typeof globalThis.matchMedia !== 'function') {
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
}
if (typeof globalThis.document === 'undefined') {
  const mkEl = (tag = 'div') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '', className: '', textContent: '', innerHTML: '', hidden: false, style: { setProperty() {} }, dataset: {},
      children: [],
      firstChild: { nodeValue: '' },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {}, getAttribute() { return null }, addEventListener() {}, removeEventListener() {},
      append(...nodes) { for (const n of nodes) if (n && typeof n === 'object') el.children.push(n) },
      appendChild(n) { if (n && typeof n === 'object') el.children.push(n); return n },
      prepend(...nodes) { for (const n of nodes) if (n && typeof n === 'object') el.children.unshift(n) },
      remove() {}, replaceChildren(...nodes) { el.children.length = 0; el.append(...nodes) },
      querySelector(sel) { return el.querySelectorAll(sel)[0] ?? mkEl() },
      querySelectorAll(sel) {
        if (sel === '.dh-rpm i') return Array.from({ length: 12 }, () => mkEl('i'))
        const out = []
        const cls = sel.startsWith('.') ? sel.slice(1) : null
        const walk = (node) => {
          for (const ch of node.children ?? []) {
            if (!cls || String(ch.className ?? '').split(/\s+/).includes(cls)) out.push(ch)
            walk(ch)
          }
        }
        walk(el)
        return out
      },
      contains: () => false,
      getContext: () => null,
    }
    return el
  }
  globalThis.document = {
    body: mkEl('body'), head: mkEl('head'), documentElement: mkEl('html'),
    createElement: mkEl, getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  }
}
if (typeof globalThis.window === 'undefined') globalThis.window = globalThis
if (typeof globalThis.innerWidth !== 'number') globalThis.innerWidth = 1920
if (typeof globalThis.innerHeight !== 'number') globalThis.innerHeight = 1080
if (typeof globalThis.addEventListener !== 'function') globalThis.addEventListener = () => {}
if (typeof globalThis.removeEventListener !== 'function') globalThis.removeEventListener = () => {}

// ── 1. Canonical no-ABI-churn damage mapping & exact GLB <-> fine-cell transform ──
{
  // Vehicle-agnostic hygiene check on `vehicle-damage-map.ts`.
  const mapSrc = readFileSync(join(here, '../../engine/page/vehicle-damage-map.ts'), 'utf8')
  const banned = ['Valor Duelist', 'valor_duelist', 'globalThis.valor', 'VD.I', 'VLR', '37.46512555', 'vs_valor', 'fs_valor']
  for (const token of banned) {
    assert.equal(mapSrc.includes(token), false, `vehicle-damage-map.ts must remain vehicle-agnostic (found "${token}")`)
  }

  // 6 authoritative vehicle.rs panels -> sculpted partIds, rig bones (20..25, 1..2), and detached physical body metadata.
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
    assert.equal(p.partMask, PANEL_PART_MASKS[i], `panel ${p.name} partMask matches vehicle-damage.ts`)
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

  // In-place parts: fenders 14/15 deform in place without ABI panel slots; Grille_FRONT follows frontBumper.
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FL.partId, SCULPTED_PART_ID.FENDER_FL)
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FL.followsPanel, null)
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FR.partId, SCULPTED_PART_ID.FENDER_FR)
  assert.equal(SCULPTED_IN_PLACE_PARTS.FENDER_FR.followsPanel, null)
  assert.equal(SCULPTED_IN_PLACE_PARTS.GRILLE_FRONT.bone, SCULPTED_BONE.PANEL_GRILLE_FRONT)
  assert.equal(SCULPTED_IN_PLACE_PARTS.GRILLE_FRONT.partId, SCULPTED_PART_ID.FRONT_BUMPER)
  assert.equal(SCULPTED_IN_PLACE_PARTS.GRILLE_FRONT.followsPanel, SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  assert.equal(sculptedPanelForBone(SCULPTED_BONE.PANEL_GRILLE_FRONT)?.index, SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  assert.equal(sculptedPanelForBone(SCULPTED_BONE.PANEL_AUX)?.index, SCULPTED_PANEL_INDEX.TAILGATE)

  // Detached wheel masks clear ONLY TIRE_* + WHEEL_* and never touch HUB_* (32..35).
  assert.equal(SCULPTED_WHEELS.length, 4)
  for (let c = 0; c < 4; c++) {
    const w = SCULPTED_WHEELS[c]
    const mask = detachedWheelsPartMask(1 << c)
    assert.equal(mask, ((1 << w.tirePartId) | (1 << w.wheelPartId)) >>> 0)
    assert.ok(w.hubPartId >= 32, `HUB_${w.name} stays outside 32-bit partMask so rotors/calipers stay mounted`)
  }

  // 6 sculpted glass panes -> 4 durable DeformState.glassCrack zones.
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
    assert.equal(intact.tierKind, tierKind)

    const damaged = computeSculptedHiddenMask({
      detached_panels: (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER) | (1 << SCULPTED_PANEL_INDEX.DOOR_L),
      detached_wheels: 1 << 3,
      glassCrack: [0.85, 0.4, 0, 0],
    }, tierKind)
    assert.equal(damaged.hasHidden, true)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.FRONT_BUMPER) & 1, 0, `${tierKind}: front bumper hidden`)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.DOOR_FL) & 1, 0, `${tierKind}: left door hidden`)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.TIRE_RR) & 1, 0, `${tierKind}: RR tire hidden`)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.WHEEL_RR) & 1, 0, `${tierKind}: RR wheel hidden`)
    assert.equal((damaged.partMask >>> SCULPTED_PART_ID.BODY) & 1, 1, `${tierKind}: body remains visible`)
    assert.equal(damaged.shatteredGlass, 1 << SCULPTED_GLASS_ZONE.FRONT, `${tierKind}: front glass shattered`)
    assert.ok((damaged.hiddenPaneMask & (1 << SCULPTED_PANE_ID.WINDSHIELD)) !== 0, `${tierKind}: windshield pane hidden`)
    assert.ok((damaged.hiddenPaneMask & (1 << SCULPTED_PANE_ID.DOOR_FL)) !== 0, `${tierKind}: detached door pane hidden`)
    assert.equal((damaged.hiddenPaneMask & (1 << SCULPTED_PANE_ID.BACKLIGHT)) !== 0, false, `${tierKind}: intact backlight visible`)
  }

  // Exact GLB-meter <-> fine-cell crash-field round-trip precision across multiple vehicle manifests.
  const syntheticSecondManifest = {
    lengthMm: 4720,
    authoredLengthMeters: 4.61,
  }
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
    // Origin [0, 0, 0] maps to exact bottom-center in fine crash-field coordinates.
    const originFine = glbMetersToCrashFineCell([0, 0, 0], c.fit, c.coarse, c.per, c.low)
    assert.ok(Math.abs(originFine[0] - (c.coarse[0] * 0.5 - c.low[0]) * c.per) < 1e-12)
    assert.ok(Math.abs(originFine[1] - (-c.low[1]) * c.per) < 1e-12)
    assert.ok(Math.abs(originFine[2] - (c.coarse[2] * 0.5 - c.low[2]) * c.per) < 1e-12)

    for (const pt of samplePoints) {
      const fine = glbMetersToCrashFineCell(pt, c.fit, c.coarse, c.per, c.low)
      const back = crashFineCellToGlbMeters(fine, c.fit, c.coarse, c.per, c.low)
      for (let a = 0; a < 3; a++) {
        assert.ok(
          Math.abs(back[a] - pt[a]) < 1e-11,
          `${c.label}: point round-trip axis ${a} drifted (${back[a]} vs ${pt[a]})`,
        )
      }
      const dFine = glbMetersDeltaToCrashFineCell(pt, c.fit, c.per)
      const dBack = crashFineDeltaToGlbMeters(dFine, c.fit, c.per)
      for (let a = 0; a < 3; a++) {
        assert.ok(
          Math.abs(dBack[a] - pt[a]) < 1e-11,
          `${c.label}: delta round-trip axis ${a} drifted (${dBack[a]} vs ${pt[a]})`,
        )
      }
    }
  }
  // Invalid inputs reject cleanly.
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
  const prim = (material) => ({
    attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
    indices: 3,
    material,
  })
  const meshes = [
    { name: 'BodyMesh', primitives: [prim(0)] },
    { name: 'GlassMesh', primitives: [prim(1)] },
    { name: 'CabinMesh', primitives: [prim(2)] },
    { name: 'WheelMesh', primitives: [prim(3)] },
  ]
  const glassMat = opaqueGlass
    ? {
        // Coarse L2–L4 tiers often bake tinted opaque glass (batch.glass === false) while keeping pane tags.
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
    // Coarse L2–L4 without door bones still tag exterior door skin + glass panes with partId/pane.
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
    // Coarse wheel geometry baked into exterior still keeps TIRE/WHEEL vs HUB partIds.
    const coarseWheelNodes = [
      addNode({ name: 'Coarse_Tire_RR', mesh: 3, extras: { partId: SCULPTED_PART_ID.TIRE_RR } }),
      addNode({ name: 'Coarse_Wheel_RR', mesh: 3, extras: { partId: SCULPTED_PART_ID.WHEEL_RR } }),
      addNode({ name: 'Coarse_Hub_RR', mesh: 3, extras: { partId: SCULPTED_PART_ID.HUB_RR } }),
    ]
    rootNodes.push(addNode({ name: 'CoarseWheels', children: coarseWheelNodes }))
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

// ── 2. End-to-end First Acceptance Milestone (real core.wasm + living + models-render + husk-street + 5-tier runtime) ──
const wasmPath = join(here, '../../engine/page/core.wasm')
if (!existsSync(wasmPath)) {
  throw new Error(`Missing ${wasmPath}. Run "npm --prefix engine run core" first.`)
}
const wasmBytes = await readFile(wasmPath)
const core = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
core.fine_cells(1)
core.bodies_set_env?.(1, 0, 0)
useFineCore(core)

const MODEL_ID = 'test_continuity_5tier'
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
assert.equal(isSculptedCarId('valor_duelist', []), false)
assert.equal(isSculptedCarId(MODEL_ID, [MODEL_ID]), true)

// Mock WebGPU device that records uploaded SculptedPose buffers & exact drawIndexed calls per vertex buffer.
const hadShaderStage = 'GPUShaderStage' in globalThis
const hadBufUsage = 'GPUBufferUsage' in globalThis
const hadTexUsage = 'GPUTextureUsage' in globalThis
if (!hadShaderStage) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
if (!hadBufUsage) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
if (!hadTexUsage) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

const poseUploads = new Map()
const drawCalls = []
let currentPassVbo = null
let currentPassPipe = null

const mockDevice = {
  limits: { minStorageBufferOffsetAlignment: 256 },
  queue: {
    writeBuffer(buf, dstOff, data, dataOff = 0, byteLen) {
      if (buf.label.startsWith('sculpted-poses-') || buf.label.startsWith('sculpted-shadow-poses-')) {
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
    label,
    size,
    getMappedRange: (off = 0, len = size - off) => new ArrayBuffer(len),
    unmap() {},
    destroy() {},
  }),
  createTexture: ({ label = '', size = [1, 1], format = 'rgba8unorm', mipLevelCount = 1, dimension = '2d', usage = 0 }) => ({
    label,
    width: Array.isArray(size) ? size[0] : size.width,
    height: Array.isArray(size) ? size[1] : size.height,
    depthOrArrayLayers: Array.isArray(size) ? (size[2] ?? 1) : (size.depthOrArrayLayers ?? 1),
    format,
    mipLevelCount,
    dimension,
    usage,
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
  setPipeline(p) { currentPassPipe = p.label },
  setBindGroup() {},
  setVertexBuffer(_slot, buf) { currentPassVbo = buf.label },
  setIndexBuffer() {},
  drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
    drawCalls.push({
      pipe: currentPassPipe,
      vbo: currentPassVbo,
      indexCount,
      instanceCount,
      firstIndex,
      baseVertex,
      firstInstance,
    })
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

  // Build flat asphalt runway & solid concrete crash wall directly in front of both cars in real `core.wasm`.
  const groundY = core.ground_at(820, 4080)
  const wallX = 870
  const rows = []
  // Smooth road apron under both lanes (z in [4065..4145])
  for (let z = 4060; z <= 4150; z++) {
    rows.push(740, 890, groundY, z, 2) // asphalt/stone surface
  }
  // Thick solid concrete wall spanning both cars' lanes at x = [870..878]
  for (let y = groundY + 1; y <= groundY + 26; y++) {
    for (let z = 4060; z <= 4150; z++) {
      rows.push(wallX, wallX + 8, y, z, 2)
    }
  }
  const editWords = [1, rows.length / 5, ...rows]
  const editRoom = core.edits_room(editWords.length)
  new Int32Array(core.memory.buffer, editRoom, editWords.length).set(editWords)
  core.world_edit(-1)

  // Spawn two identical 4-wheel cars in `core.wasm`:
  //   - Car A (lane z = 4074): Summoned sculpted car (`looks: []`, `husk: { id: MODEL_ID }`, `modelId: MODEL_ID`).
  //   - Car B (lane z = 4118): Ambient traffic sculpted car (`looks: []`, `modelId: MODEL_ID`, collected via `models-render.ts`).
  const specA = car([800, groundY + 2, 4074])
  const specB = car([800, groundY + 2, 4118])

  const spawnCoreVehicle = (spec) => {
    const room = core.edits_room(spec.cells.length)
    new Int32Array(core.memory.buffer, room, spec.cells.length).set(spec.cells)
    const n = core.living_spawn(...spec.size, ...spec.low, 0)
    const id = core.living_last()
    const m = Float32Array.from([
      spec.motor.front, spec.motor.grip, spec.motor.power, spec.motor.top, spec.motor.steer,
      spec.motor.hover, spec.motor.lift, spec.motor.upright, spec.motor.turns, spec.motor.jump, spec.motor.tough,
      ...spec.motor.feet.flatMap((f) => [...f.at, f.reach, f.steers ? 1 : 0, f.drives ? 1 : 0]),
    ])
    const mRoom = core.edits_room(m.length)
    new Float32Array(core.memory.buffer, mRoom, m.length).set(m)
    assert.equal(core.living_motor(id, m.length), 1)
    const words = new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice()
    return { id, words }
  }

  const spawnedA = spawnCoreVehicle(specA)
  const spawnedB = spawnCoreVehicle(specB)

  // Headless `living()` client with `looks: []` (zero fine/hero skins) + real `createModelsRender()` for traffic car B.
  const pieces = new Map()
  const made = makeThings()
  const mkPiece = (born) => ({
    pos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
    rot: [0, 0, 0, 1],
    cell: 1,
    meshDrawn: false,
    born: { ...born },
    lamps: [0, 0, 1, 1],
    destroy() {},
  })

  const worldStub = {
    base: 'http://127.0.0.1:0/world',
    me: 'tester',
    fetch: async () => new Response('{}'),
    ask: async () => true,
    drive() {},
    ride: async () => 'ok',
    onliving: null,
  }
  const alive = living({
    world: worldStub,
    made: () => made,
    piece: (id) => pieces.get(id),
    look: (kinds, size) => mkPiece({ id: 0, cells: kinds.length, size: [...size], com: [0, 0, 0], low: [0, 0, 0], faces: new Uint32Array(0) }),
    pose: { x: 800, y: groundY + 4, z: 4074, yaw: 0, pitch: 0 },
    ground: () => groundY,
    solid: () => false,
    send() {},
    wake() {},
    hud: {
      panel: () => globalThis.document.createElement('div'),
      key: () => globalThis.document.createElement('button'),
      cue: () => ({ remove() {} }), card() {}, notice() {}, badge() {},
    },
    input: { held: () => false, turn: () => [0, 0], push: () => () => {}, stick: [0, 0] },
  })

  // Wire `ECHO` + `LOG` + `LIVING` for BOTH cars (zero `fine`, zero `hero`, pure sculpted `looks: []`!).
  const ctrlA = controlsOf({
    scheme: 'drive',
    motor: specA.motor,
    seats: specA.seats,
    size: specA.size,
    eye: specA.eye,
    husk: { id: MODEL_ID, pack: MODEL_ID },
  })
  assert.equal(controlsOf({ scheme: 'drive', motor: specA.motor, plate: null }).plate, null, 'bare plate mounts reach a shared world')
  assert.ok(!('plate' in controlsOf({ scheme: 'drive', motor: specA.motor, plate: 'own:suv' })), 'one player\'s plate name does not')
  const ctrlB = controlsOf({
    scheme: 'drive',
    motor: specB.motor,
    seats: specB.seats,
    size: specB.size,
    eye: specB.eye,
  })
  const makeThingRows = (spec) => {
    const out = []
    for (let y = 0; y < spec.size[1]; y++) for (let z = 0; z < spec.size[2]; z++) for (let x = 0; x < spec.size[0];) {
      const k = spec.cells[x + spec.size[0] * (z + spec.size[2] * y)]
      if (!k) { x++; continue }
      let x1 = x + 1
      while (x1 < spec.size[0] && spec.cells[x1 + spec.size[0] * (z + spec.size[2] * y)] === k) x1++
      out.push(spec.low[0] + x, spec.low[0] + x1, spec.low[1] + y, spec.low[2] + z, k)
      x = x1
    }
    return out
  }
  const rowsA = makeThingRows(specA)
  const rowsB = makeThingRows(specB)
  const allStruck = []
  const allSkinClips = []
  const allBorns = []
  const feedWords = (words, opts = {}) => {
    const told = readTold(words)
    for (const b of told.born) {
      allBorns.push(b)
      const prev = pieces.get(b.id)
      const p = mkPiece(b)
      if (prev) {
        p.pos = [...prev.pos]
        p.rot = [...prev.rot]
        p.meshDrawn = prev.meshDrawn
        p.deform = prev.deform
      }
      pieces.set(b.id, p)
    }
    for (const m of told.moves) {
      const p = pieces.get(m.id)
      if (p) { p.pos = [...m.pos]; p.rot = [...m.rot] }
    }
    for (const id of told.broke) pieces.delete(id)
    for (const s of told.struck) allStruck.push(s)
    for (const sc of told.skinClips) allSkinClips.push(sc)
    alive.heard({ words, ms: 0, bodies: core.bodies_count(), tried: 0, burning: 0, flowing: false, released: false, ...opts }, told)
    return told
  }

  made.heard({
    by: 'tester',
    edit: [1, rowsA.length / 5, ...rowsA],
    box: [...specA.low, specA.low[0] + specA.size[0], specA.low[1] + specA.size[1], specA.low[2] + specA.size[2]],
    thing: { id: 'summoned-a', name: 'Summoned Sculpted', wish: '', at: [820, groundY + 4, 4083], size: specA.size, facing: 'east', controls: ctrlA },
  }, false)
  made.heard({
    by: 'tester',
    edit: [1, rowsB.length / 5, ...rowsB],
    box: [...specB.low, specB.low[0] + specB.size[0], specB.low[1] + specB.size[1], specB.low[2] + specB.size[2]],
    thing: { id: 'traffic-b', name: 'Traffic Sculpted', wish: '', at: [820, groundY + 4, 4127], size: specB.size, facing: 'east', controls: ctrlB },
  }, false)
  feedWords(spawnedA.words)
  feedWords(spawnedB.words)
  assert.equal(typeof worldStub.onliving, 'function', 'living() attached world.onliving handler')
  worldStub.onliving({ thing: 'summoned-a', body: spawnedA.id })
  worldStub.onliving({ thing: 'traffic-b', body: spawnedB.id })

  const thingA = alive.things.find((t) => t.id === spawnedA.id)
  const thingB = alive.things.find((t) => t.id === spawnedB.id)
  assert.ok(thingA && thingB, 'both summoned and traffic sculpted cars live in living.things')
  // Explicitly verify `looks: []` (zero fine/hero skins) and give traffic car B its sculpted `modelId` (no `husk` needed).
  thingA.modelId = MODEL_ID
  thingB.modelId = MODEL_ID
  assert.equal(alive.pieces(thingA).worn.length, 0, 'summoned sculpted car starts with looks: []')
  assert.equal(alive.pieces(thingB).worn.length, 0, 'traffic sculpted car starts with looks: []')

  // Wire traffic car B into the real `createModelsRender()` living-car street collector.
  const vehicles = new VehicleTable()
  const trafficModel = {
    id: MODEL_ID,
    name: MODEL_ID,
    kind: 'car',
    size: [...specB.size],
    front: 0,
    long: specB.size[0],
    wide: specB.size[2],
    body: { palette: [0, (20 << 8) | 12], roles: ['', 'paint'], runs: '' },
    looks: [],
    variants: [],
  }
  const livingTrafficCar = {
    id: 501,
    seed: 17,
    model: trafficModel,
    paint: -1,
    x: 820,
    y: groundY + 2,
    z: 4127,
    heading: 0,
    pitch: 0,
    roll: 0,
    lamps: [0, 0, 1, 1],
    lifecycle: { state: 'awake', thing: thingB },
  }
  const modelsRender = createModelsRender(
    {
      cars: new URL('https://example.invalid/cars/'),
      hour: () => 12,
      pieces: {
        add() { throw new Error('voxel pieces.add must NEVER run for sculpted traffic cars (#2166)') },
        detail() { return 0 },
      },
      alive,
    },
    vehicles,
    {
      changedNear: () => false,
      hasLoadedGround: () => true,
      wheelAt: () => 0,
      roadAt: () => 0,
    },
    {
      getSimTime: () => 1.0,
      getPendingCars: () => [],
      getParkedCars: () => [],
      getTrafficCars: () => [],
      getLivingCars: () => [livingTrafficCar],
    },
  )

  // Combined collector matching `games/voxels-world/places/sf/main.ts` (`modelsRender.huskCars` + `alive.huskCars`).
  const collectCars = (id, out) => {
    modelsRender.huskCars(id, out)
    alive.huskCars(id, out)
    return out
  }

  const dummyBuf = mockDevice.createBuffer({ label: 'dummy', size: 256 })
  const dummyTex = mockDevice.createTexture({ label: 'dummy', size: [1, 1] })
  const makePrepareInput = (cam, wheelMap) => ({
    width: 1920,
    height: 1080,
    format: 'rgba16float',
    view: cam,
    prevView: cam,
    prevAspect: 1920 / 1080,
    ndcJitter: [0, 0],
    temporal: false,
    writeVelocity: false,
    cameraCut: true,
    sun: [0.3, 0.85, 0.42, 1],
    sunColour: [1, 0.95, 0.9, 1],
    ambient: [0.2, 0.25, 0.3, 1],
    tubeLights: dummyBuf,
    knobs: dummyBuf,
    world: { globals: dummyBuf, sunMap: dummyTex.createView(), localLights: dummyBuf },
    wheels: wheelMap,
    rain: 0,
  })
  const makeShadowsStub = (center) => ({
    uniformBuffer: dummyBuf,
    stats: () => ({
      sunDir: [0.3, 0.85, 0.42],
      snappedOrigins: [[center[0], center[1], center[2]], [center[0], center[1], center[2]]],
      cascadeRadii: [6000, 12000],
      cascade0Alone: 6000,
    }),
  })
  const makeCam = (targetPos, dist) => ({
    eye: [targetPos[0] - dist, targetPos[1] + 6, targetPos[2]],
    forward: [1, 0, 0],
    right: [0, 0, 1],
    up: [0, 1, 0],
    tanHalf: 0.5,
  })
  const renderFrameAt = (cam, wheelMap) => {
    street.collectAll(collectCars, cam, 1920, 1080)
    const prepared = street.prepare(makePrepareInput(cam, wheelMap))
    assert.equal(prepared, true, 'street.prepare() succeeded for visible sculpted cars')
    drawCalls.length = 0
    street.record(mockPass)
    street.recordGlass(mockPass)
    const colorDraws = drawCalls.slice()
    const colorIndices = colorDraws.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)

    const casts = street.castShadows(makeShadowsStub(cam.eye))
    assert.equal(casts, true, 'street.castShadows() succeeded for visible sculpted cars')
    drawCalls.length = 0
    street.recordShadow(mockPass, 0)
    const shadowDraws = drawCalls.slice()
    const shadowIndices = shadowDraws.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    return {
      stats: street.stats(),
      colorDraws,
      colorIndices,
      shadowDraws,
      shadowIndices,
      poses: poseUploads.get(`sculpted-poses-${MODEL_ID}`) ?? new Float32Array(0),
    }
  }

  // Settle both cars on the runway for a few ticks and measure intact baseline triangles at every tier L0..L4.
  for (let i = 0; i < 20; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) feedWords(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice(), { step: true })
  }
  const bodyA = pieces.get(spawnedA.id)
  const bodyB = pieces.get(spawnedB.id)
  assert.ok(bodyA && bodyB, 'both coarse rigid bodies exist before impact')

  // Capture intact baseline color & shadow index counts at each LOD distance (L0..L4).
  // Use single-car collect helper for exact per-tier intact vs damaged triangle comparison on Car A.
  const lodSteps = [
    { name: 'L0', level: 0, dist: 50 },
    { name: 'L1', level: 1, dist: 240 },
    { name: 'L2', level: 2, dist: 650 },
    { name: 'L3', level: 3, dist: 1800 },
    { name: 'L4', level: 4, dist: 5000 },
  ]
  const renderSingleCarAt = (carThing, dist, wheelMap) => {
    const body = pieces.get(carThing.id)
    assert.ok(body)
    const cam = makeCam(body.pos, dist)
    street.collectAll((id, out) => {
      const all = collectCars(id, out)
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i].key !== carThing.id) all.splice(i, 1)
      }
      return all
    }, cam, 1920, 1080)
    assert.equal(body.meshDrawn, true, `car ${carThing.id} meshDrawn stays true at dist=${dist}`)
    assert.equal(street.ownsPiece(body), true, `street owns car ${carThing.id} at dist=${dist}`)
    const prepared = street.prepare(makePrepareInput(cam, wheelMap))
    assert.equal(prepared, true)
    drawCalls.length = 0
    street.record(mockPass)
    street.recordGlass(mockPass)
    const colorIndices = drawCalls.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    const casts = street.castShadows(makeShadowsStub(body.pos))
    assert.equal(casts, true)
    drawCalls.length = 0
    street.recordShadow(mockPass, 0)
    const shadowIndices = drawCalls.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    const stats = street.stats()
    const poses = poseUploads.get(`sculpted-poses-${MODEL_ID}`) ?? new Float32Array(0)
    return { stats, colorIndices, shadowIndices, poses }
  }

  const intactBaselineByLod = new Map()
  for (const step of lodSteps) {
    const res = renderSingleCarAt(thingA, step.dist)
    assert.equal(res.stats.byLevel[step.level], 1, `intact baseline hit expected ${step.name} (byLevel=${JSON.stringify(res.stats.byLevel)})`)
    intactBaselineByLod.set(step.name, { colorIndices: res.colorIndices, shadowIndices: res.shadowIndices })
  }

  // Verify intact baseline for BOTH cars together.
  const intactBoth = renderFrameAt(makeCam([820, groundY + 4, 4096], 240))
  assert.equal(intactBoth.stats.cars, 2, 'both summoned and traffic sculpted cars seen by street')
  assert.equal(intactBoth.stats.drawn, 2, 'both cars drawn on sculpted renderer')
  assert.equal(bodyA.meshDrawn, true, 'summoned car starts with meshDrawn=true')
  assert.equal(bodyB.meshDrawn, true, 'traffic car starts with meshDrawn=true')
  ok('intact baseline established across L0-L4 for summoned & traffic sculpted cars (looks: [])')

  // ── Step 1 & 2: Real collision impact in core.wasm -> DeformState + panel_health drop + physical detached body ──
  // Launch both cars head-on into the solid concrete wall at x = 870 (`112 cells/s` = ~25 mph with stock tough=120).
  assert.equal(core.living_kick(spawnedA.id, 112, 0, 0), 1)
  assert.equal(core.living_kick(spawnedB.id, 112, 0, 0), 1)
  for (let i = 0; i < 65; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) feedWords(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice(), { step: true })
  }

  // Verify real STRUCK events arrived for BOTH cars.
  assert.ok(allStruck.some((s) => s.a === spawnedA.id || s.b === spawnedA.id), 'summoned car received real STRUCK from core.wasm')
  assert.ok(allStruck.some((s) => s.a === spawnedB.id || s.b === spawnedB.id), 'traffic car received real STRUCK from core.wasm')

  // Verify DeformState recorded impacts cleanly even with `looks: []`, and real `buildCrashField` succeeds!
  const deformA = alive.damage(thingA)
  const deformB = alive.damage(thingB)
  assert.ok(deformA && deformA.impactCount >= 1, `summoned car recorded crash impacts with looks: [] (count=${deformA?.impactCount})`)
  assert.ok(deformB && deformB.impactCount >= 1, `traffic car recorded crash impacts with looks: [] (count=${deformB?.impactCount})`)
  assert.equal(pieces.get(spawnedA.id)?.deform, deformA, 'summoned coarse body carries DeformState directly')
  assert.equal(pieces.get(spawnedB.id)?.deform, deformB, 'traffic coarse body carries DeformState directly')
  assert.ok(deformA.cornerDamage[0] > 0 || deformA.cornerDamage[1] > 0, `summoned car recorded front cornerDamage (${Array.from(deformA.cornerDamage)})`)
  assert.ok(deformB.cornerDamage[0] > 0 || deformB.cornerDamage[1] > 0, `traffic car recorded front cornerDamage (${Array.from(deformB.cornerDamage)})`)
  const crashBuiltA = buildCrashField(deformA, false)
  const crashBuiltB = buildCrashField(deformB, false)
  assert.ok(crashBuiltA && crashBuiltA.dims[0] > 0, 'real core.wasm crash_field_build succeeded for looks: [] summoned car')
  assert.ok(crashBuiltB && crashBuiltB.dims[0] > 0, 'real core.wasm crash_field_build succeeded for looks: [] traffic car')

  // Verify `panel_health` dropped and front bumper detached onto an existing physical detached body (`living/mod.rs:1271`).
  const physLenA = core.living_damage_get(spawnedA.id)
  const physLenB = core.living_damage_get(spawnedB.id)
  const physA = unpackPhysicalDamage(new Uint32Array(core.memory.buffer, core.living_damage_ptr(), physLenA))
  const physB = unpackPhysicalDamage(new Uint32Array(core.memory.buffer, core.living_damage_ptr(), physLenB))
  assert.ok(physA && physB)
  assert.equal(physA.panel_health[SCULPTED_PANEL_INDEX.FRONT_BUMPER], 0, `summoned frontBumper panel_health dropped to 0 (got ${physA.panel_health[0]})`)
  assert.equal(physB.panel_health[SCULPTED_PANEL_INDEX.FRONT_BUMPER], 0, `traffic frontBumper panel_health dropped to 0 (got ${physB.panel_health[0]})`)
  assert.ok((physA.detached_panels & (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER)) !== 0, 'summoned detached_panels bit 0 set')
  assert.ok((physB.detached_panels & (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER)) !== 0, 'traffic detached_panels bit 0 set')

  // Verify real SKIN_CLIP cutKind=5 parent + child records AND real detached physical rigid bodies spawned!
  const parsedClipsA = allSkinClips
    .filter((sc) => sc.parentId === spawnedA.id)
    .map(parseDetachedPanelSkinClip)
    .filter(Boolean)
  const parsedClipsB = allSkinClips
    .filter((sc) => sc.parentId === spawnedB.id)
    .map(parseDetachedPanelSkinClip)
    .filter(Boolean)
  const parentClipA = parsedClipsA.find((c) => c.role === 'parent' && c.panel.index === SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  const childClipA = parsedClipsA.find((c) => c.role === 'child' && c.panel.index === SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  const parentClipB = parsedClipsB.find((c) => c.role === 'parent' && c.panel.index === SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  const childClipB = parsedClipsB.find((c) => c.role === 'child' && c.panel.index === SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  assert.ok(parentClipA && childClipA, 'summoned car emitted both parent and child SKIN_CLIP cutKind=5 for frontBumper')
  assert.ok(parentClipB && childClipB, 'traffic car emitted both parent and child SKIN_CLIP cutKind=5 for frontBumper')
  assert.ok(allBorns.some((b) => b.id === childClipA.bodyId), `summoned detached physical panel body #${childClipA.bodyId} spawned`)
  assert.ok(allBorns.some((b) => b.id === childClipB.bodyId), `traffic detached physical panel body #${childClipB.bodyId} spawned`)
  assert.ok((thingA.detachedPanels & 1) !== 0, 'summoned thing.detachedPanels synced immediately with looks: []')
  assert.ok((thingB.detachedPanels & 1) !== 0, 'traffic thing.detachedPanels synced immediately with looks: []')
  ok('real wall crash: DeformState recorded (looks: []), panel_health dropped & front bumper detached onto physical rigid bodies')

  // ── Step 3: Zero voxel pop-back across EVERY damage state (impacts, panel, wheel, shattered glass, carved, wrecked, remount) ──
  // Drive windshield past shatter threshold (`>= 0.72`), crack rear glass below shatter (`0.42`), and detach RR wheel (`bit 3`).
  deformA.glassCrack[SCULPTED_GLASS_ZONE.FRONT] = 0.88
  deformA.glassCrack[SCULPTED_GLASS_ZONE.REAR] = 0.42
  deformA.revision++
  thingA.shatteredGlass = shatteredGlassMaskFromCracks(deformA.glassCrack, thingA.shatteredGlass ?? 0)
  deformB.glassCrack[SCULPTED_GLASS_ZONE.FRONT] = 0.85
  deformB.revision++
  thingB.shatteredGlass = shatteredGlassMaskFromCracks(deformB.glassCrack, thingB.shatteredGlass ?? 0)
  const wheelStateMap = new Map([
    [spawnedA.id, {
      steer: 0,
      surface: { speedKmh: 0, heat: 0, grime: 0 },
      wheels: [
        { steer: 0, roll: 0, susp: 0, heat: 0, detached: false },
        { steer: 0, roll: 0, susp: 0, heat: 0, detached: false },
        { steer: 0, roll: 0, susp: 0, heat: 0, detached: false },
        { steer: 0, roll: 0, susp: 0, heat: 0, detached: true },
      ],
    }],
  ])
  // `car()` uses rear-first `motor.feet` ([RL=0, RR=1, FL=2, FR=3]): bit 1 is RR (corner 3) -> hides TIRE_RR/WHEEL_RR!
  if (thingA.state) thingA.state.detachedWheels = 1 << 1
  if (thingB.state) thingB.state.detachedWheels = 1 << 1

  // Also test structural carved + wrecked + dismount/remount continuity (ZERO voxel pop-back!).
  const liveBodyA = pieces.get(spawnedA.id)
  const liveBodyB = pieces.get(spawnedB.id)
  assert.ok(liveBodyA && liveBodyB)
  // Mount, dismount, and remount Car A while damaged.
  alive.mount(thingA)
  assert.equal(alive.riding, thingA)
  alive.mount(null)
  assert.equal(alive.riding, null)
  alive.mount(thingA)
  assert.equal(alive.riding, thingA)

  // Verify collectors emit BOTH damaged cars with expected `partMask` & `shatteredGlass`, even when carved/wrecked!
  const testStates = [
    { label: 'damaged+panel+wheel+shattered', carved: false, wrecked: false },
    { label: 'carved', carved: true, wrecked: false },
    { label: 'wrecked', carved: true, wrecked: true },
  ]
  for (const st of testStates) {
    if (st.carved) {
      // Simulate carved BORN arriving on both sculpted cars.
      feedWords(new Uint32Array(0))
      alive.heard({}, {
        edits: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [], skinClips: [],
        born: [
          { ...liveBodyA.born, carved: true },
          { ...liveBodyB.born, carved: true },
        ],
      })
    }
    if (thingA.state) thingA.state.wrecked = st.wrecked
    if (thingB.state) thingB.state.wrecked = st.wrecked

    const posesOut = collectCars(MODEL_ID, [])
    assert.equal(posesOut.length, 2, `${st.label}: both summoned and traffic sculpted cars collected (got ${posesOut.length})`)
    const poseA = posesOut.find((p) => p.key === spawnedA.id)
    const poseB = posesOut.find((p) => p.key === spawnedB.id)
    assert.ok(poseA && poseB, `${st.label}: poses present for both cars`)
    assert.equal((poseA.partMask >>> SCULPTED_PART_ID.FRONT_BUMPER) & 1, 0, `${st.label}: summoned frontBumper hidden in partMask`)
    assert.equal((poseB.partMask >>> SCULPTED_PART_ID.FRONT_BUMPER) & 1, 0, `${st.label}: traffic frontBumper hidden in partMask`)
    assert.equal((poseA.partMask >>> SCULPTED_PART_ID.TIRE_RR) & 1, 0, `${st.label}: summoned RR tire hidden in partMask`)
    assert.equal((poseA.partMask >>> SCULPTED_PART_ID.TIRE_FL) & 1, 1, `${st.label}: intact FL tire stays visible (rear-first foot 1 -> RR)`)
    assert.ok((poseA.shatteredGlass & (1 << SCULPTED_GLASS_ZONE.FRONT)) !== 0, `${st.label}: summoned windshield shattered`)
    assert.ok((poseB.shatteredGlass & (1 << SCULPTED_GLASS_ZONE.FRONT)) !== 0, `${st.label}: traffic windshield shattered`)

    const frame = renderFrameAt(makeCam([liveBodyA.pos[0], liveBodyA.pos[1], (liveBodyA.pos[2] + liveBodyB.pos[2]) * 0.5], 240), wheelStateMap)
    assert.equal(frame.stats.cars, 2, `${st.label}: street sees both cars`)
    assert.equal(frame.stats.drawn, 2, `${st.label}: street draws both cars on sculpted mesh`)
    assert.ok(frame.stats.damaged >= 2, `${st.label}: street reports both cars damaged (got ${frame.stats.damaged})`)
    assert.equal(pieces.get(spawnedA.id)?.meshDrawn, true, `${st.label}: summoned meshDrawn === true (zero voxel pop-back)`)
    assert.equal(pieces.get(spawnedB.id)?.meshDrawn, true, `${st.label}: traffic meshDrawn === true (zero voxel pop-back)`)
    assert.equal(street.ownsPiece(pieces.get(spawnedA.id)), true, `${st.label}: street owns summoned coarse body`)
    assert.equal(street.ownsPiece(pieces.get(spawnedB.id)), true, `${st.label}: street owns traffic coarse body`)
  }
  // Restore non-wrecked flag so we specifically verify single-pane windshield shatter vs intact backlight across LODs.
  if (thingA.state) thingA.state.wrecked = false
  if (thingB.state) thingB.state.wrecked = false
  ok('zero voxel pop-back (meshDrawn === true) verified across impacts, detached panel/wheel, shattered glass, carved, wrecked & remount')

  // ── Step 4: Full LOD transition L0 -> L1 -> L2 -> L3 -> L4 -> L0 preserves detached panel & glass with ZERO regrowth ──
  // Expected exact skipped indices on our synthetic GLBs:
  //   - Detached FRONT_BUMPER hides Paint_FRONT_BUMPER (3 idx) + Grille_FRONT (3 idx) = 6 exterior indices.
  //   - Detached RR wheel hides RR Tire (3 idx) + RR Rim/Wheel (3 idx) = 6 wheel indices (RR Brake & RR Rotor HUB_RR stay drawn!).
  //   - Shattered front zone hides Windshield pane (3 idx) — EVEN on coarse L2/L3/L4 tiers with opaque glass!
  //   Total color skipped = 15 indices on every tier; shadow skips 6 (FRONT_BUMPER + Grille) + 6 (RR Tire + RR Wheel) + (opaque glass windshield 3 on L2-L4).
  const lodSequence = [
    ...lodSteps,
    lodSteps[0], // Return to L0 to verify round-trip stability!
  ]
  for (const step of lodSequence) {
    const base = intactBaselineByLod.get(step.name)
    const dmg = renderSingleCarAt(thingA, step.dist, wheelStateMap)
    assert.equal(dmg.stats.byLevel[step.level], 1, `damaged LOD transition hit ${step.name} (byLevel=${JSON.stringify(dmg.stats.byLevel)})`)
    const colorSkipped = base.colorIndices - dmg.colorIndices
    assert.equal(
      colorSkipped,
      15,
      `${step.name}: detached frontBumper+grille (6) + RR tire/wheel (6) + shattered windshield (3) = 15 skipped indices (got ${colorSkipped}, base=${base.colorIndices}, dmg=${dmg.colorIndices})`,
    )
    const expectedShadowSkipped = step.level >= 2 ? 15 : 12
    const shadowSkipped = base.shadowIndices - dmg.shadowIndices
    assert.equal(
      shadowSkipped,
      expectedShadowSkipped,
      `${step.name}: shadow skipped ${expectedShadowSkipped} indices without regrowing detached panels/wheels/shattered glass (got ${shadowSkipped})`,
    )
    // Verify `SculptedPose` glassCrack & lampDamage scalars stay populated on every tier.
    assert.ok(
      Math.abs(dmg.poses[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 0] - 0.88) < 1e-4,
      `${step.name}: front glassCrack preserved in SculptedPose`,
    )
    assert.ok(
      Math.abs(dmg.poses[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 1] - 0.42) < 1e-4,
      `${step.name}: rear glassCrack preserved in SculptedPose`,
    )
    assert.ok(
      dmg.poses[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0] > 0 || dmg.poses[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 1] > 0,
      `${step.name}: front lampDamage preserved in SculptedPose`,
    )
  }
  ok('LOD transitions L0 -> L1 -> L2 -> L3 -> L4 -> L0 preserved detached panel, detached wheel (HUB kept) & cracked/shattered glass with zero regrowth')

  // ── Step 5: Repair (core.living_repair + clean durable snapshot) restores all panels, glass & intact counts cleanly ──
  // Repair Car A via real `core.living_repair` + `alive.heard({ repaired })`.
  assert.equal(core.living_repair(spawnedA.id), 1, 'core.living_repair succeeded for summoned car')
  const repairFlushN = core.bodies_flush()
  const repairWords = repairFlushN > 0 ? new Uint32Array(core.memory.buffer, core.bodies_words(), repairFlushN).slice() : new Uint32Array(0)
  feedWords(repairWords, { repaired: spawnedA.id })

  const repairedPhysA = unpackPhysicalDamage(
    new Uint32Array(core.memory.buffer, core.living_damage_ptr(), core.living_damage_get(spawnedA.id)),
  )
  assert.deepEqual(repairedPhysA?.panel_health, [1, 1, 1, 1, 1, 1], 'core.living_repair restored all 6 panel_health slots to 1')
  assert.equal(repairedPhysA?.detached_panels, 0, 'core.living_repair cleared detached_panels')

  // Verify non-monotonic durable snapshot replacement (Minor 2) & shared-world `alive.repair(thing)` (M2):
  //   1. Rev 4 detaches frontBumper + hood and shatters front + rear glass on `looks: []`.
  //   2. Rev 6 replaces with detached_panels=0, glassCrack=[0.1, 0, 0, 0] + light impact -> panels & shattered glass clear!
  //   3. Rev 7 re-applies detached panels + shattered glass, then calling `alive.repair(thingB)` directly in shared-world
  //      mode restores ALL panels, shattered glass, partMask=0xffffffff, and impactCount=0 (zero half-restored state).
  const dmgSnap = damageOf({
    ...freshDamageSnapshot(4),
    detached_panels: (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER) | (1 << SCULPTED_PANEL_INDEX.HOOD),
    glassCrack: [0.85, 0.82, 0, 0],
    impacts: [{ at: [38, 4, 9], speed: 70, push: 18000 }],
  })
  assert.ok(dmgSnap)
  made.heard({ by: 'the world', thing: { id: 'traffic-b', controls: { ...ctrlB, damage: dmgSnap } } }, true)
  const reconciledPoseB = collectCars(MODEL_ID, []).find((p) => p.key === spawnedB.id)
  assert.ok(reconciledPoseB, 'traffic sculpted car stays collected after durable damage snapshot')
  assert.equal((reconciledPoseB.partMask >>> SCULPTED_PART_ID.HOOD) & 1, 0, 'reconcileDamage hides durable detached hood with looks: []')
  assert.equal((reconciledPoseB.shatteredGlass & (1 << SCULPTED_GLASS_ZONE.REAR)) !== 0, true, 'reconcileDamage shatters durable rear glass with looks: []')

  // Non-monotonic snapshot replacement (Minor 2): rev 6 heals panels & shattered glass while keeping a light dent.
  const partialHealedSnap = damageOf({
    ...freshDamageSnapshot(6),
    detached_panels: 0,
    partMask: HERO_ALL_PARTS,
    glassCrack: [0.1, 0, 0, 0],
    impacts: [{ at: [38, 4, 9], speed: 24, push: 2500 }],
  })
  assert.ok(partialHealedSnap)
  made.heard({ by: 'the world', thing: { id: 'traffic-b', controls: { ...ctrlB, damage: partialHealedSnap } } }, true)
  assert.equal(thingB.detachedPanels ?? 0, 0, 'non-monotonic rev 6 cleared stale detachedPanels')
  assert.equal(thingB.shatteredGlass ?? 0, 0, 'non-monotonic rev 6 cleared stale shatteredGlass')
  const partialHealedPoseB = collectCars(MODEL_ID, []).find((p) => p.key === spawnedB.id)
  assert.equal((partialHealedPoseB?.partMask ?? HERO_ALL_PARTS) >>> 0, HERO_ALL_PARTS >>> 0, 'non-monotonic rev 6 restored hood & front bumper')

  // Shared-world `alive.repair(thingB)` (M2): re-apply rev 7 panel/glass damage, then invoke `alive.repair(thingB)` directly!
  const dmgSnap7 = damageOf({
    ...freshDamageSnapshot(7),
    detached_panels: (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER) | (1 << SCULPTED_PANEL_INDEX.HOOD),
    glassCrack: [0.85, 0.82, 0, 0],
    impacts: [{ at: [38, 4, 9], speed: 70, push: 18000 }],
  })
  assert.ok(dmgSnap7)
  made.heard({ by: 'the world', thing: { id: 'traffic-b', controls: { ...ctrlB, damage: dmgSnap7 } } }, true)
  assert.equal((collectCars(MODEL_ID, []).find((p) => p.key === spawnedB.id)?.partMask >>> SCULPTED_PART_ID.HOOD) & 1, 0)
  alive.repair(thingB)
  const localRepairedPoseB = collectCars(MODEL_ID, []).find((p) => p.key === spawnedB.id)
  assert.equal((localRepairedPoseB?.partMask ?? HERO_ALL_PARTS) >>> 0, HERO_ALL_PARTS >>> 0, 'M2: shared-world alive.repair() restored all panels (zero half-restored state)')
  assert.equal(localRepairedPoseB?.shatteredGlass ?? 0, 0, 'M2: shared-world alive.repair() cleared shatteredGlass')
  assert.equal(alive.damage(thingB)?.impactCount ?? 0, 0, 'M2: shared-world alive.repair() cleared impacts')

  const cleanSnap = damageOf(freshDamageSnapshot(8))
  assert.ok(cleanSnap)
  made.heard({ by: 'the world', thing: { id: 'traffic-b', controls: { ...ctrlB, damage: cleanSnap } } }, true)

  // Verify BOTH cars restored cleanly to full intact state while keeping `meshDrawn === true`.
  for (const [label, thing] of [['summoned', thingA], ['traffic', thingB]]) {
    assert.equal(thing.detachedPanels ?? 0, 0, `${label}: detachedPanels cleared after repair`)
    assert.equal(thing.shatteredGlass ?? 0, 0, `${label}: shatteredGlass cleared after repair`)
    const d = alive.damage(thing)
    assert.ok(!d || d.impactCount === 0, `${label}: DeformState impactCount restored to 0`)
    if (d) {
      assert.deepEqual(Array.from(d.glassCrack), [0, 0, 0, 0], `${label}: glassCrack cleared to [0,0,0,0]`)
      assert.deepEqual(Array.from(d.cornerDamage), [0, 0, 0, 0], `${label}: cornerDamage cleared to [0,0,0,0]`)
    }
  }

  const repairedPoses = collectCars(MODEL_ID, [])
  assert.equal(repairedPoses.length, 2, 'both repaired cars remain collected on sculpted renderer')
  for (const p of repairedPoses) {
    assert.equal((p.partMask ?? HERO_ALL_PARTS) >>> 0, HERO_ALL_PARTS >>> 0, `car ${p.key}: partMask restored to all-visible`)
    assert.equal(p.shatteredGlass ?? 0, 0, `car ${p.key}: shatteredGlass restored to 0`)
    assert.equal(Boolean(p.carved), false, `car ${p.key}: carved flag cleared after repair`)
  }

  // Verify exact intact triangle & shadow index restoration on every LOD tier L0..L4 after repair!
  for (const step of lodSteps) {
    const base = intactBaselineByLod.get(step.name)
    const restored = renderSingleCarAt(thingA, step.dist)
    assert.equal(restored.colorIndices, base.colorIndices, `${step.name}: repair restored exact intact color index count`)
    assert.equal(restored.shadowIndices, base.shadowIndices, `${step.name}: repair restored exact intact shadow index count`)
    assert.equal(restored.poses[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 0], 0, `${step.name}: repaired pose glassCrack cleared`)
    assert.equal(restored.poses[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0], 0, `${step.name}: repaired pose lampDamage cleared`)
    assert.equal(pieces.get(spawnedA.id)?.meshDrawn, true, `${step.name}: meshDrawn stays true after repair`)
  }
  const restoredBoth = renderFrameAt(makeCam([820, groundY + 4, 4096], 240))
  assert.equal(restoredBoth.stats.damaged, 0, 'street.stats().damaged returns to 0 after repairing both cars')
  assert.equal(pieces.get(spawnedA.id)?.meshDrawn, true, 'summoned car meshDrawn === true after repair')
  assert.equal(pieces.get(spawnedB.id)?.meshDrawn, true, 'traffic car meshDrawn === true after repair')

  // Minor 1 regression check: a permanently carved wheel (`detachedWheels = 1`, `needsRepair = false`)
  // after repair must NOT resurrect the Repair button on remount/LIVE sync.
  if (thingA.state) {
    thingA.state.needsRepair = false
    thingA.state.detachedWheels = 1
  }
  alive.mount(null)
  alive.mount(thingA)
  // Check via a fresh solo living() controller with an inspectable `living` HUD panel for exact Repair button hidden state,
  // AND test the solo street `coarseMesh` / `wearHero` (`coarseHusk`) production shape + M1 stock build non-leak!
  {
    const soloPanels = new Map()
    const soloPieces = new Map()
    const soloAlive = living({
      piece: (id) => soloPieces.get(id),
      look: (kinds, size) => mkPiece({ id: 0, cells: kinds.length, size: [...size], com: [0, 0, 0], low: [0, 0, 0], faces: new Uint32Array(0) }),
      pose: { x: 800, y: groundY + 4, z: 4074, yaw: 0, pitch: 0 },
      ground: () => groundY,
      solid: () => false,
      send() {},
      wake() {},
      hud: {
        panel: (name) => { const el = globalThis.document.createElement('div'); soloPanels.set(name, el); return el },
        key: () => globalThis.document.createElement('button'),
        cue: () => ({ remove() {} }), card() {}, notice() {}, badge() {},
      },
      input: { held: () => false, turn: () => [0, 0], push: () => () => {}, stick: [0, 0] },
    })

    // Solo street traffic `coarseMesh` -> `wearHero` (`coarseHusk` worn look) production shape for opted-in sculpted car!
    const specC = car([800, groundY + 2, 4096])
    const soloSpawnPromise = soloAlive.spawn({
      ...specC,
      modelId: MODEL_ID,
      husk: { id: MODEL_ID },
      coarseMesh: { size: [specC.size[0] * 4, specC.size[1] * 4, specC.size[2] * 4], per: 4, low: [0, 0, 0] },
    })
    const soloBorn = { id: 901, cells: specC.cells.length, size: [...specC.size], com: [specC.size[0] / 2, specC.size[1] / 2, specC.size[2] / 2], low: [...specC.low], faces: new Uint32Array(0) }
    soloPieces.set(901, mkPiece(soloBorn))
    soloAlive.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, burning: 0, flowing: false, released: false, spawned: 901 }, {
      edits: [], born: [soloBorn], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [],
      live: [{ id: 901, speed: 0, feet: 4, touches: 4, go: 0, turn: 0, rise: 0, aloft: false, boosting: false, launching: false, needsRepair: false, wrecked: false, boost: 1, burnout: 0, detachedWheels: 1, wear: 0, frame: [0, 0, 0, 1] }],
      figures: [], poses: [], skinClips: [],
    })
    const soloThing = await soloSpawnPromise
    assert.equal(soloAlive.pieces(soloThing).worn.length, 1, 'solo coarseMesh sculpted car wears coarseHusk look via wearHero')

    // Minor 1 check: mounted car with permanently carved wheel (`detachedWheels=1`, `needsRepair=false`) hides Repair button!
    soloAlive.mount(soloThing)
    const livingPanel = soloPanels.get('living')
    const findBtn = (node, act) => {
      if (node?.dataset?.act === act) return node
      for (const ch of node?.children ?? []) { const hit = findBtn(ch, act); if (hit) return hit }
      return null
    }
    const repairBtn = findBtn(livingPanel, 'repair')
    assert.ok(repairBtn, 'mounted solo car created Repair button')
    assert.equal(repairBtn.hidden, true, 'Minor 1: carved wheel with needsRepair=false keeps Repair button hidden')

    // Inflict impact + detached panel SKIN_CLIP + carved BORN on the `coarseHusk` worn sculpted car -> stays collected & meshDrawn!
    soloAlive.hit(soloThing, [800 + specC.size[0], groundY + 6, 4096 + specC.size[2] / 2], [-1, 0, 0], 85, 16000)
    soloAlive.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, burning: 0, flowing: false, released: false }, {
      edits: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [],
      born: [{ ...soloBorn, carved: true }],
      skinClips: [{ childId: 901, parentId: 901, off: [0, 0, 0], size: specC.size, cutKind: 5, params: [0, 1, 0, 0, 0, 0, 0, 0], mask: new Uint32Array(1) }],
    })
    assert.equal(repairBtn.hidden, false, 'detached panel & dent reveals Repair button')
    const soloPoses = soloAlive.huskCars(MODEL_ID, [])
    assert.equal(soloPoses.length, 1, 'damaged carved coarseHusk sculpted car stays in huskCars')
    assert.equal((soloPoses[0].partMask >>> SCULPTED_PART_ID.FRONT_BUMPER) & 1, 0, 'coarseHusk detached frontBumper hidden')
    street.collectAll((id, out) => (id === MODEL_ID ? soloAlive.huskCars(id, out) : out), makeCam(soloPieces.get(901).pos, 60), 1920, 1080)
    assert.equal(soloPieces.get(901).meshDrawn, true, 'coarseHusk sculpted body meshDrawn === true while carved/damaged')
    assert.equal(soloAlive.pieces(soloThing).worn[0].meshDrawn, true, 'coarseHusk worn piece meshDrawn === true while carved/damaged')

    // Repair via `heard({ repaired: 901 })` restores coarseHusk cleanly!
    soloAlive.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, burning: 0, flowing: false, released: false, repaired: 901 }, {
      edits: [], born: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [], skinClips: [],
    })
    assert.equal((soloAlive.huskCars(MODEL_ID, [])[0]?.partMask ?? HERO_ALL_PARTS) >>> 0, HERO_ALL_PARTS >>> 0, 'coarseHusk repair restored all panels')
    assert.equal(repairBtn.hidden, true, 'coarseHusk repair re-hid Repair button')

    // M1 regression test: in a stock HSK1 build (`sculptedCars: []`, so `sculptedModels === []`), a carved `valor_duelist`
    // MUST keep legacy HSK1 exclusion (`alive.huskCars('valor_duelist', []).length === 0`, zero #1151 regression!).
    const stockStreet = createHuskStreet(mockDevice, ['valor_duelist'], {
      indirect: false, warmShadows: false, warmVelocity: false, sculptedCars: [],
    })
    try {
      setHuskStreet(stockStreet)
      assert.deepEqual(stockStreet.sculptedModels, [], 'stock street has empty sculptedModels')
      const stockCarPromise = soloAlive.spawn({
        ...specC,
        modelId: 'valor_duelist',
        husk: { id: 'valor_duelist' },
      })
      const stockBorn = { id: 902, cells: specC.cells.length, size: [...specC.size], com: [specC.size[0] / 2, specC.size[1] / 2, specC.size[2] / 2], low: [...specC.low], faces: new Uint32Array(0) }
      soloPieces.set(902, mkPiece(stockBorn))
      soloAlive.heard({ words: new Uint32Array(0), ms: 0, bodies: 2, tried: 0, burning: 0, flowing: false, released: false, spawned: 902 }, {
        edits: [], born: [stockBorn], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [], skinClips: [],
      })
      await stockCarPromise
      assert.equal(soloAlive.huskCars('valor_duelist', []).length, 1, 'intact stock valor_duelist collected by HSK1 pass')
      soloAlive.heard({ words: new Uint32Array(0), ms: 0, bodies: 2, tried: 0, burning: 0, flowing: false, released: false }, {
        edits: [], born: [{ ...stockBorn, carved: true }], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [], skinClips: [],
      })
      assert.equal(soloAlive.huskCars('valor_duelist', []).length, 0, 'M1: carved stock valor_duelist excluded from intact HSK1 pass when sculptedModels=[]')
    } finally {
      setHuskStreet(street)
      stockStreet.unload()
    }
  }
  ok('repair (core.living_repair, shared-world alive.repair, non-monotonic snapshots), coarseHusk solo path, carved-wheel button & M1 stock HSK1 isolation verified')

  console.log('sculpted-car-living-continuity ok')
} finally {
  setHuskStreet(null)
  street.unload()
  globalThis.fetch = origFetch
}

