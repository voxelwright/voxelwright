// #1776 (Phase 4A): Pure-Node ABI/layout contract, OBB world bounds, coarse pool-pressure LOD fallback,
// synthetic unified 4^3 paged brick encoder, and SunMaps moving shadow-tile invalidation checks.
//
//   node engine/test/dynamic-sbv-abi.mjs

import assert from 'node:assert/strict'
import {
  DYNAMIC_SBV_DESC_BYTES,
  DYNAMIC_SBV_DESC_VERSION,
  DYNAMIC_SBV_DESC_WORDS,
  DYNAMIC_SBV_DESC_WGSL,
  DYNAMIC_SBV_FLAGS,
  SBV_WORD_BODY_ID,
  SBV_WORD_EXTENTS_PACKED,
  SBV_WORD_FLAGS_LOD,
  SBV_WORD_LOCAL_ORIGIN_X,
  SBV_WORD_LOCAL_ORIGIN_Y,
  SBV_WORD_LOCAL_ORIGIN_Z,
  SBV_WORD_POOL_ROOT,
  SBV_WORD_POS_X,
  SBV_WORD_POS_Y,
  SBV_WORD_POS_Z,
  SBV_WORD_QUAT_W,
  SBV_WORD_QUAT_X,
  SBV_WORD_QUAT_Y,
  SBV_WORD_QUAT_Z,
  SBV_WORD_REGION_HANDLE,
  SBV_WORD_VOXEL_SCALE,
  encodeSyntheticPagedSbv,
  evaluateDynamicSbvLod,
  initSyntheticPagedPoolHeader,
  packDynamicSbvDesc,
  packExtents,
  packFlagsLod,
  sbvWorldBoundsCells,
  unpackDynamicSbvDesc,
  unpackExtents,
  unpackFlags,
  unpackLod,
  validateDynamicSbvDescLayout,
} from '../page/dynamic-sbv-desc.ts'
import { SunMaps } from '../page/sun.ts'

let passed = 0
let failed = 0
function check(cond, msg) {
  if (cond) {
    console.log(`  ok  ${msg}`)
    passed++
  } else {
    console.error(`  FAIL  ${msg}`)
    failed++
  }
}

// 1. Pinned 64-byte (16 x u32, 16-byte aligned) DynamicSbvDesc ABI contract (matches 4B #1777).
check(DYNAMIC_SBV_DESC_VERSION === 1, 'ABI version is 1')
check(DYNAMIC_SBV_DESC_BYTES === 64 && DYNAMIC_SBV_DESC_WORDS === 16, 'DynamicSbvDesc is exactly 64 bytes (16 x u32)')
const wordOffsets = [
  SBV_WORD_BODY_ID, SBV_WORD_REGION_HANDLE, SBV_WORD_POOL_ROOT, SBV_WORD_FLAGS_LOD,
  SBV_WORD_POS_X, SBV_WORD_POS_Y, SBV_WORD_POS_Z, SBV_WORD_VOXEL_SCALE,
  SBV_WORD_QUAT_X, SBV_WORD_QUAT_Y, SBV_WORD_QUAT_Z, SBV_WORD_QUAT_W,
  SBV_WORD_LOCAL_ORIGIN_X, SBV_WORD_LOCAL_ORIGIN_Y, SBV_WORD_LOCAL_ORIGIN_Z, SBV_WORD_EXTENTS_PACKED,
]
check(wordOffsets.every((w, i) => w === i), 'all 16 word offsets are contiguous 0..15')
check(validateDynamicSbvDescLayout().ok, 'validateDynamicSbvDescLayout self-check passes')

// Verify WGSL struct field order & exact 16-field layout.
const wgslStructMatch = DYNAMIC_SBV_DESC_WGSL.match(/struct DynamicSbvDesc\s*\{([\s\S]*?)\}/)
const wgslFields = wgslStructMatch
  ? wgslStructMatch[1].split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//'))
  : []
const expectedWgslFields = [
  'body_id: u32,',
  'region_handle: u32,',
  'pool_root: u32,',
  'flags_lod: u32,',
  'pos_x: f32,',
  'pos_y: f32,',
  'pos_z: f32,',
  'voxel_scale: f32,',
  'quat_x: f32,',
  'quat_y: f32,',
  'quat_z: f32,',
  'quat_w: f32,',
  'local_origin_x: i32,',
  'local_origin_y: i32,',
  'local_origin_z: i32,',
  'extents_packed: u32,',
]
check(
  wgslFields.length === 16 && wgslFields.every((f, i) => f === expectedWgslFields[i]),
  'WGSL DynamicSbvDesc struct matches exact 16-word ABI field order and types',
)

// 2. Bit-packing & negative signed local_origin round-trip across multiple strided records.
{
  const buf = new ArrayBuffer(3 * DYNAMIC_SBV_DESC_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  const i32 = new Int32Array(buf)

  const extP = packExtents(1023, 512, 64)
  const extU = unpackExtents(extP)
  check(extU[0] === 1023 && extU[1] === 512 && extU[2] === 64, 'extents_packed 10-bit packing round-trips max bounds')

  const fl = packFlagsLod(DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW | DYNAMIC_SBV_FLAGS.TELEPORTED, 3)
  check(unpackLod(fl) === 3 && unpackFlags(fl) === (DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW | DYNAMIC_SBV_FLAGS.TELEPORTED),
    'flags_lod packs 4-bit LOD and 28-bit flags without overlap')

  packDynamicSbvDesc({
    bodyId: 77,
    regionHandle: 4096,
    poolRoot: 24576,
    lod: 1,
    flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
    posMetres: [12.5, 4.25, -8.75],
    voxelScale: 0.1,
    quat: [0, 0, 2, 0], // unnormalized -> should normalize to [0, 0, 1, 0]
    localOrigin: [-32, -16, -4],
    extents: [64, 32, 8],
  }, u32, f32, i32, 2)
  const rec = unpackDynamicSbvDesc(u32, f32, i32, 2)
  check(
    rec.bodyId === 77 && rec.regionHandle === 4096 && rec.poolRoot === 24576 && rec.lod === 1
    && Math.abs(rec.quat[2] - 1) < 1e-6 && Math.abs(rec.quat[3]) < 1e-6
    && rec.localOrigin[0] === -32 && rec.localOrigin[1] === -16 && rec.localOrigin[2] === -4
    && rec.extents[0] === 64 && rec.extents[1] === 32 && rec.extents[2] === 8,
    'strided pack/unpack normalizes quaternion and preserves negative local_origin and extents',
  )
}

// 3. Rotated OBB world bounds in 10 cm world cells (f64 SF coordinates).
{
  const box = sbvWorldBoundsCells(
    [51600, 10, 66400],
    0.1,
    [0, Math.SQRT1_2, 0, Math.SQRT1_2], // 90 deg yaw around +Y: swaps local X & Z
    [-10, 0, -4],
    [20, 12, 8],
  )
  // Local center is (0, 6, 0), half-extents (10, 6, 4) -> rotated half-extents (4, 6, 10).
  const ok = Math.abs(box[0] - (516000 - 4)) < 1e-6
    && Math.abs(box[3] - (516000 + 4)) < 1e-6
    && Math.abs(box[1] - 100) < 1e-6
    && Math.abs(box[4] - 112) < 1e-6
    && Math.abs(box[2] - (664000 - 10)) < 1e-6
    && Math.abs(box[5] - (664000 + 10)) < 1e-6
  check(ok, 'sbvWorldBoundsCells computes exact rotated OBB bounds at SF f64 coordinates')
}

// 4. Coarse brick LOD fallback under GPU pool pressure (phone/constrained vs desktop).
{
  const normalDesktop = evaluateDynamicSbvLod({ poolUsageRatio: 0.50, constrained: false, activeCount: 8, distanceCells: 100, baseLod: 0 })
  const elevPhone = evaluateDynamicSbvLod({ poolUsageRatio: 0.78, constrained: true, activeCount: 8, distanceCells: 100, baseLod: 0 })
  const critPhoneNear = evaluateDynamicSbvLod({ poolUsageRatio: 0.92, constrained: true, activeCount: 8, distanceCells: 80, baseLod: 0 })
  const critPhoneMid = evaluateDynamicSbvLod({ poolUsageRatio: 0.92, constrained: true, activeCount: 8, distanceCells: 180, baseLod: 0 })
  const normalDesktopSame = evaluateDynamicSbvLod({ poolUsageRatio: 0.78, constrained: false, activeCount: 8, distanceCells: 100, baseLod: 0 })
  check(
    normalDesktop.effectiveLod === 0 && !normalDesktop.demotedByPressure && normalDesktop.pressureLevel === 'normal',
    'normal desktop pressure keeps full LOD 0 near camera',
  )
  check(
    elevPhone.effectiveLod === 1 && elevPhone.demotedByPressure && elevPhone.pressureLevel === 'elevated'
    && normalDesktopSame.effectiveLod === 0,
    '78% pool usage demotes constrained phone tier to LOD 1 while desktop stays LOD 0',
  )
  check(
    critPhoneNear.effectiveLod === 2 && critPhoneMid.effectiveLod === 3 && critPhoneNear.pressureLevel === 'critical',
    '92% critical constrained pressure demotes to LOD 2 (brick) near and LOD 3 (mid proxy) mid-range',
  )
}

// 5. Unified 4^3 synthetic paged brick encoder produces valid directories across all 5 AttrPool modes.
{
  const pool = new Uint32Array(131072)
  let cursor = initSyntheticPagedPoolHeader(pool)
  const modes = [0, 1, 2, 3, 4]
  let allOk = true
  for (const mode of modes) {
    const enc = encodeSyntheticPagedSbv(
      pool,
      cursor,
      [8, 8, 8],
      (x, y, z) => ((((x + y * 3 + z * 5) & 15) + 1) << 8) | ((x + y) & 1 ? 8 : 7),
      mode,
    )
    const rootLo = pool[enc.poolRoot]
    const midTable = pool[enc.poolRoot + 260]
    const firstBrick = pool[midTable]
    const brickMode = pool[firstBrick + 2] >>> 28
    if (enc.brickCount !== 8 || rootLo === 0 || brickMode !== mode) allOk = false
    cursor = enc.nextCursor
  }
  check(allOk, 'encodeSyntheticPagedSbv encodes valid 4^3 paged directories for all 5 AttrPool modes (0..4)')
}

// 6. SunMaps.spoilDynamic & dynamicTilesFor track moving shadow footprints and clear trails without churn.
{
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  const fakeDevice = {
    createTexture() {
      return { createView() { return {} }, destroy() {} }
    },
  }
  const sunMaps = new SunMaps(fakeDevice, 3, [0.4, 0.8, 0.44], 512)
  // Mark initial surrounding tiles as drawn via plan().
  const initTiles = sunMaps.plan([0, 20, 0], 64, true)
  check(initTiles.length > 0, `SunMaps planned ${initTiles.length} initial tiles`)

  const boxA = [-16, 10, -16, 16, 42, 16]
  const boxB = [160, 10, 160, 192, 42, 192]
  const tilesA = sunMaps.dynamicTilesFor([boxA], 16)
  check(tilesA.length > 0, `dynamicTilesFor located ${tilesA.length} overlapped drawn tiles for caster A`)
  sunMaps.recordDynamicShadowTiles(tilesA)

  // First spoil for boxA marks tilesA dirty; stationary repeat marks 0 (zero static churn).
  const dirtied1 = sunMaps.spoilDynamic([boxA])
  const dirtiedStationary = sunMaps.spoilDynamic([boxA])
  check(dirtied1 > 0 && dirtiedStationary === 0, `spoilDynamic dirtied ${dirtied1} tiles on spawn, 0 when stationary`)

  // Plan schedules those dirty tiles immediately with high priority.
  const plannedA = sunMaps.plan([0, 20, 0], 16, true)
  check(plannedA.length >= tilesA.length, `plan prioritized ${plannedA.length} moving shadow tiles`)
  sunMaps.recordDynamicShadowTiles(tilesA)

  // Moving from boxA -> boxB dirties BOTH old (boxA) and new (boxB) tiles so old shadow clears cleanly.
  const tilesB = sunMaps.dynamicTilesFor([boxB], 16)
  const dirtiedMove = sunMaps.spoilDynamic([boxB])
  check(dirtiedMove >= tilesA.length && tilesB.length > 0,
    `moving caster dirtied ${dirtiedMove} union tiles (erasing old boxA footprint + refreshing boxB)`)

  // Removing all casters dirties the remaining footprint so shadows disappear completely.
  sunMaps.plan([0, 20, 0], 16, true)
  sunMaps.recordDynamicShadowTiles(tilesB)
  const dirtiedClear = sunMaps.spoilDynamic([])
  check(dirtiedClear >= tilesB.length, `clearing all casters dirtied ${dirtiedClear} tiles to restore clean static shadows`)
}

assert.equal(failed, 0, `${failed} check(s) failed`)
console.log(`dynamic-sbv-abi: ${passed}/${passed} checks passed`)
