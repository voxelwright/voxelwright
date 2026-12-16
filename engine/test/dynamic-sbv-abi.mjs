// #1776 (Phase 4A): Pure-Node ABI/layout contract, OBB world bounds, coarse pool-pressure LOD fallback,
// synthetic unified 4^3 paged brick encoder, and SunMaps moving shadow-tile invalidation checks.
//
//   node engine/test/dynamic-sbv-abi.mjs

import assert from 'node:assert/strict'
import { createDynamicSbvRenderer } from '../page/dynamic-sbv.ts'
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

  // Sub-cell downward movement (0.2 cells) triggers spoilDynamic and tileStaticGen increments on static plan().
  sunMaps.plan([0, 20, 0], 16, true)
  const genBefore = sunMaps.tileStaticGen(tilesA[0].level, tilesA[0].slotX, tilesA[0].slotY, tilesA[0].tx, tilesA[0].ty)
  const subCell0 = [-16, 10.0, -16, 16, 42.0, 16]
  const subCell1 = [-16, 9.8, -16, 16, 41.8, 16]
  sunMaps.spoilDynamic([subCell0])
  sunMaps.plan([0, 20, 0], 16, true)
  const dirtiedSubCell = sunMaps.spoilDynamic([subCell1])
  const genAfter = sunMaps.tileStaticGen(tilesA[0].level, tilesA[0].slotX, tilesA[0].slotY, tilesA[0].tx, tilesA[0].ty)
  check(dirtiedSubCell > 0 && genAfter > genBefore, `0.2-cell downward motion dirtied ${dirtiedSubCell} tiles and static gen rose ${genBefore} -> ${genAfter}`)

  // #1880: the real sky moves the sun a quarter of a degree a minute. The maps must serve through it: with every
  // tile thrown away the shadows went out for seconds, a minute apart.
  {
    const eye = [53074, 520, 66339], sky = (minutes) => { const a = 0.7 + 0.00436 * minutes; return [Math.cos(a) * 0.6, 0.64, Math.sin(a) * 0.6] }
    const sun = new SunMaps(fakeDevice, 3, sky(0), 512)
    const settle = () => { let n = 0; do { sun.plan(eye, 16, true); n++ } while (sun.undrawn > 0 && n < 400); return n }
    settle()
    const held = () => Array.from({ length: 3 }, (_, L) => [...sun.tell(L, eye).drawn]).flat().join()
    const full = held(), far = [eye[0] + 60, eye[1] + 30, eye[2] - 40]
    const before = [sun.uOf(eye), sun.vOf(eye), sun.sOf(eye)], farBefore = [sun.uOf(far), sun.vOf(far), sun.sOf(far)]
    sun.turn(sky(1))
    const off = Math.max(...[sun.uOf(eye), sun.vOf(eye), sun.sOf(eye)].map((v, i) => Math.abs(v - before[i])))
    const farOff = Math.max(...[sun.uOf(far), sun.vOf(far), sun.sOf(far)].map((v, i) => Math.abs(v - farBefore[i])))
    check(held() === full && off < 1e-6 && farOff < 0.5, `a minute's turn keeps every drawn sun tile in place (${off.toExponential(1)} cells out at the eye, ${farOff.toFixed(2)} at 8 m)`)
    const corner = { level: 1, slotX: 0, slotY: 0, tx: Math.floor(sun.uOf(eye) / 128), ty: Math.floor(sun.vOf(eye) / 128) }
    const [cu] = sun.corner(corner, eye), base = sun.tell(1, eye).base[0], texel = ((cu / 2 + base) % 512 + 512) % 512
    check(Math.abs(texel - ((corner.tx * 64) % 512 + 512) % 512 - 0.5) < 1e-6, 'a tile is drawn where the shader then looks for it')
    const again = new Set(); let frames = 0
    for (; frames < 400; frames++) { const t = sun.plan(eye, 8, true); if (sun.undrawn) break; if (t.length < 8) break; for (const x of t) again.add(`${x.level}:${x.tx}:${x.ty}`) }
    check(sun.undrawn === 0 && again.size >= 3 * 49 - 8, `and draws each of them again (${again.size} in ${frames} frames)`)
    sun.turn(sky(2)); sun.turn(sky(3)); sun.plan(eye, 0, true)
    check(sun.undrawn === 3 * 49, 'a tile two turns old is not used')
    settle(); sun.turn(sky(60)); sun.plan(eye, 0, true)
    check(sun.undrawn === 3 * 49, 'a new hour still draws everything again')
  }

  // Finding 3 regression: moving dynamic caster every frame MUST NOT starve undrawn tiles even at cap = 1.
  const sunStarve = new SunMaps(fakeDevice, 3, [0.4, 0.8, 0.44], 512)
  sunStarve.plan([0, 20, 0], 4, true)
  const undrawnStart = sunStarve.undrawn
  let distinctDrawn = new Set()
  for (let frame = 0; frame < 12; frame++) {
    const movedBox = [-16, 10 - frame * 0.25, -16, 16, 42 - frame * 0.25, 16]
    sunStarve.spoilDynamic([movedBox])
    const picked = sunStarve.plan([0, 20, 0], 1, true)
    for (const t of picked) distinctDrawn.add(`${t.level}:${t.tx}:${t.ty}`)
  }
  const undrawnEnd = sunStarve.undrawn
  check(
    undrawnEnd <= undrawnStart - 12 && distinctDrawn.size >= 12,
    `cap=1 moving caster did not starve undrawn tiles (undrawn ${undrawnStart} -> ${undrawnEnd}, distinct=${distinctDrawn.size})`,
  )

  // Finding 3b regression: overdue (>600 frames) tiles MUST NOT starve at cap = 1 under repeated dynamic invalidation.
  const sunOverdue = new SunMaps(fakeDevice, 1, [0.4, 0.8, 0.44], 512)
  sunOverdue.plan([0, 20, 0], 64, true) // draw all 49 tiles at level 0
  const overdueTilesPicked = new Set()
  for (let frame = 0; frame < 1250; frame++) {
    const movedBox = [-16, 10 - (frame & 7) * 0.25, -16, 16, 42 - (frame & 7) * 0.25, 16]
    sunOverdue.spoilDynamic([movedBox])
    const picked = sunOverdue.plan([0, 20, 0], 1, true)
    for (const t of picked) overdueTilesPicked.add(`${t.tx}:${t.ty}`)
  }
  check(
    overdueTilesPicked.size >= 40,
    `cap=1 moving caster did not starve 600-frame overdue tiles (distinct=${overdueTilesPicked.size}/49 over 1250 frames)`,
  )

  // Finding 2b regression: SunMaps.trade() transfers renderGen, increments tradeEpoch, and spoils transferred overlays.
  const tradeDevice = {
    createTexture() { return { createView() { return {} }, destroy() {} } },
    createCommandEncoder() { return { copyTextureToTexture() {}, finish() { return {} } } },
    queue: { submit() {} },
  }
  const sunA = new SunMaps(tradeDevice, 2, [0.4, 0.8, 0.44], 512)
  const sunB = new SunMaps(tradeDevice, 2, [0.4, 0.8, 0.44], 512)
  const plannedTradeA = sunA.plan([0, 20, 0], 64, true)
  sunA.recordDynamicShadowTiles([plannedTradeA[0]])
  const genBeforeTrade = sunA.tileStaticGen(plannedTradeA[0].level, plannedTradeA[0].slotX, plannedTradeA[0].slotY, plannedTradeA[0].tx, plannedTradeA[0].ty)
  const epA0 = sunA.tradeEpoch, epB0 = sunB.tradeEpoch
  sunA.trade(sunB, tradeDevice)
  const genOnB = sunB.tileStaticGen(plannedTradeA[0].level, plannedTradeA[0].slotX, plannedTradeA[0].slotY, plannedTradeA[0].tx, plannedTradeA[0].ty)
  const genOnA = sunA.tileStaticGen(plannedTradeA[0].level, plannedTradeA[0].slotX, plannedTradeA[0].slotY, plannedTradeA[0].tx, plannedTradeA[0].ty)
  const refreshedOnB = sunB.plan([0, 20, 0], 4, true)
  check(
    sunA.tradeEpoch === epA0 + 1 && sunB.tradeEpoch === epB0 + 1
    && genBeforeTrade > 0 && genOnB === genBeforeTrade && genOnA === 0
    && refreshedOnB.some(t => t.level === plannedTradeA[0].level && t.slotX === plannedTradeA[0].slotX && t.slotY === plannedTradeA[0].slotY),
    `SunMaps.trade() bumped tradeEpoch, transferred renderGen (${genBeforeTrade}), and queued transferred overlay for clean refresh`,
  )
}

// 7. Actual `createDynamicSbvRenderer.setRawDescriptors` UTM-scale precision (`originMetres` + `positionsF64` sidecar).
{
  globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  const mockGpuDevice = {
    createShaderModule() { return { getCompilationInfo: () => Promise.resolve({ messages: [] }) } },
    createComputePipelineAsync() { return Promise.resolve({}) },
    createBindGroupLayout() { return {} },
    createPipelineLayout() { return {} },
    createBindGroup() { return {} },
    createBuffer({ size }) {
      const ab = new ArrayBuffer(size)
      return { size, getMappedRange() { return ab }, unmap() {}, destroy() {} }
    },
    createTexture() { return { createView() { return {} }, destroy() {} } },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
  }
  const sbv = createDynamicSbvRenderer(mockGpuDevice)
  const originM = [500_000.0, 10.0, 4_183_000.0]
  const localPosM = [12.3456, 2.5, -7.8901]
  const trueWorldM = [originM[0] + localPosM[0], originM[1] + localPosM[1], originM[2] + localPosM[2]]
  const rawBuf = new ArrayBuffer(DYNAMIC_SBV_DESC_BYTES)
  const u32 = new Uint32Array(rawBuf), f32 = new Float32Array(rawBuf), i32 = new Int32Array(rawBuf)
  packDynamicSbvDesc({
    bodyId: 501,
    regionHandle: 1,
    poolRoot: 0x80000008,
    lod: 0,
    flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
    posMetres: localPosM,
    voxelScale: 0.1,
    quat: [0, 0, 0, 1],
    localOrigin: [-4, -4, -4],
    extents: [8, 8, 8],
  }, u32, f32, i32, 0)

  // Path A: setRawDescriptors with shared f64 `originMetres` + region-relative f32 descriptor.
  sbv.setRawDescriptors(u32, 1, { originMetres: originM })
  const boxOrigin = sbv.shadowCasterBounds()[0]
  const centerOriginZ = (boxOrigin[2] + boxOrigin[5]) * 0.5
  const errOriginCells = Math.abs(centerOriginZ - trueWorldM[2] * 10)

  // Path B: setRawDescriptors with authoritative f64 `positionsF64` sidecar across an anchor boundary.
  const shiftedWorldM = new Float64Array([trueWorldM[0] + 6.4, trueWorldM[1], trueWorldM[2] + 6.41234])
  sbv.setRawDescriptors(u32, 1, { positionsF64: shiftedWorldM })
  const boxSidecar = sbv.shadowCasterBounds()[0]
  const centerSidecarZ = (boxSidecar[2] + boxSidecar[5]) * 0.5
  const errSidecarCells = Math.abs(centerSidecarZ - shiftedWorldM[2] * 10)
  const anchorA = Math.floor((centerOriginZ - 1) / 64) * 64
  const anchorB = Math.floor((centerSidecarZ - 1) / 64) * 64
  const deltaAcrossAnchor = (centerSidecarZ - anchorB) - (centerOriginZ - anchorA) + (anchorB - anchorA)
  sbv.destroy()

  check(
    errOriginCells < 1e-3 && errSidecarCells < 1e-6 && anchorB !== anchorA && Math.abs(deltaAcrossAnchor - 64.1234) < 1e-3,
    `setRawDescriptors preserved UTM precision via originMetres (err=${errOriginCells.toExponential(2)}) and positionsF64 (err=${errSidecarCells.toExponential(2)}) across anchor shift`,
  )
}

// Record real renderer and paging commands without a GPU. Keep the fence unresolved
// until the assertions have inspected both generations of viewport buffers.
{
  const passes = [], groups = [], copies = [], buffers = [], textures = []
  const writes = new Map()
  const fence = Promise.withResolvers()
  let standalone = 0, submissions = 0, maps = 0
  const begin = ({ label }) => {
    passes.push(label)
    return {
      setBindGroup() {}, setPipeline() {}, setViewport() {}, setScissorRect() {},
      dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, drawIndirect() {}, end() {},
    }
  }
  const encoder = {
    beginComputePass: begin, beginRenderPass: begin, clearBuffer() {}, copyBufferToBuffer() {},
    copyTextureToTexture(src, dst) { copies.push([src, dst]) },
    finish() {},
  }
  const device = {
    createCommandEncoder() { standalone++; return encoder },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipelineAsync: async () => ({}), createComputePipelineAsync: async () => ({}),
    createComputePipeline: () => ({}), createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
    createBindGroup(d) { groups.push(d.label); return d },
    createTexture(d) { textures.push(d.label); return { ...d, createView: () => ({}), destroy() {} } },
    createBuffer(d) {
      const b = { ...d, getMappedRange: () => new ArrayBuffer(d.size), unmap() {},
        destroy() { this.dead = true }, async mapAsync() { maps++ } }
      buffers.push(b)
      return b
    },
    queue: {
      submit() { submissions++ }, writeTexture() {}, onSubmittedWorkDone: () => fence.promise,
      writeBuffer(b, offset, data) { writes.set(b.label, new Float32Array(data).slice()) },
    },
  }
  const renderer = createDynamicSbvRenderer(device)
  await renderer.warm()
  const to = { size: [160, 120], color: {}, depth: {} }
  const camera = { eye: [0, 0, 0], forward: [0, 0, 1], right: [-1, 0, 0], up: [0, 1, 0], tanHalf: 1 }
  const opts = { poolBuffer: {}, globalsBuffer: {}, looksBuffer: {}, sunMapView: {}, localLightsBuffer: {}, anchor: camera.eye }
  const volumes = [{ bodyId: 1, regionHandle: 1, poolRoot: 128, posMetres: [0, 0, 4],
    quat: [0, 0, 0, 1], localOrigin: [0, 0, 0], extents: [8, 8, 8] }]
  renderer.setVolumes(volumes)
  const draw = (options = opts) => {
    passes.length = 0
    assert.equal(renderer.render(encoder, to, camera, options), true)
    return passes.includes('dynamic-sbv-trace-pass2')
  }
  check(!draw() && passes.includes('hiz-pyramid-spd') && !passes.some(p => p.endsWith('pass2')),
    'cold draw builds history without recovery passes')
  assert.ok(draw())
  const depths = [to.depth, {}]
  to.depth = depths[1]
  assert.ok(draw())
  const warmGroups = groups.length
  for (let i = 0; i < 32; i++) {
    to.depth = depths[i % 2]
    assert.ok(draw())
  }
  check(groups.length === warmGroups && textures.filter(t => t.startsWith('hiz-pyramid-')).length === 1,
    '32 steady frames reuse every bind group and one depth pyramid')
  assert.equal(draw({ ...opts, preserveHistory: true }), false)
  assert.ok(draw())
  for (const reset of [
    () => renderer.setVolumes([]), () => renderer.setRawDescriptors(new Uint32Array()),
    () => renderer.noteEmptyFrame(), () => renderer.clear(),
  ]) {
    reset()
    assert.equal(renderer.stats().hasPrevHiZ, false)
    renderer.setVolumes(volumes)
    assert.equal(draw(), false)
    assert.equal(writes.get('dynamic-sbv-frame-u1')[11], 0)
    assert.equal(writes.get('dynamic-sbv-meta')[7], 0)
    assert.ok(draw())
    assert.equal(writes.get('dynamic-sbv-meta')[7], 1)
  }
  check(!draw({ ...opts, hizEnabled: false }) && !draw(), 'all empty paths reset poses and camera, disabled Hi-Z cannot leave stale depth')
  const old = buffers.filter(b => /dynamic-sbv-(tile-bins|active-tiles)/.test(b.label))
  to.size = [640, 480]
  assert.equal(draw(), false)
  await Promise.resolve()
  assert.ok(old.length === 2 && old.every(b => !b.dead))
  fence.resolve()
  await Promise.resolve()
  check(old.every(b => b.dead), 'viewport growth retires both buffers after the queue fence')

  const sun = () => new SunMaps(device, 1, [0.4, 0.8, 0.44], 512)
  const a = sun(), b = sun(), c = sun()
  const cast = (m, tiles) => renderer.castSunShadows(encoder, m, { ...opts, tiles, eye: camera.eye, sunFar: 0 })
  const tiles = a.plan(camera.eye, 64, true).slice(0, 16)
  assert.equal(cast(a, tiles), 16)
  renderer.setVolumes(volumes)
  passes.length = copies.length = 0
  check(cast(a, tiles) === 0 && !passes.length && !copies.length, 'republished sleeping casters skip the entire shadow overlay')
  volumes[0].posMetres[0] += 0.001
  renderer.setVolumes(volumes)
  assert.equal(cast(a, tiles), 16)
  a.spoilAll()
  a.plan(camera.eye, 64, true)
  check(cast(a, tiles) === 16 && cast(a, tiles) === 0, 'movement and static redraw both wake sleeping shadows')
  assert.equal(cast(b, b.plan(camera.eye, 64, true)), 16)
  copies.length = 0
  assert.equal(cast(c, c.plan(camera.eye, 64, true)), 16)
  for (let i = 0; i < 16; i++) {
    const [src, dst] = copies[i * 2]
    assert.equal(dst.texture, a.texture)
    assert.equal(src.texture.label, 'dynamic-sbv-sun-scratch')
    assert.deepEqual(src.origin, copies[i * 2 + 1][1].origin)
  }
  check(copies.length === 32, 'eviction restores each old map tile before overwriting the backup')
  renderer.destroy()

  const { createDebrisShards, SHARD_INDEX_COUNT } = await import('../page/debris-shards.ts')
  const shards = await createDebrisShards(device, { capacity: 64 })
  const args = shards.indirectBuffer
  assert.equal(writes.get(args.label)[0], SHARD_INDEX_COUNT)
  writes.delete(args.label)
  const commands = []
  const shardEncoder = {
    clearBuffer(b, offset, size) { if (b === args) commands.push([offset, size]) },
    beginComputePass(d) { commands.push('compute'); return begin(d) },
  }
  shards.step(shardEncoder, { camera, dt: 1 / 60, viewport: [160, 120] })
  shards.clear(shardEncoder)
  check(!writes.has(args.label) && JSON.stringify(commands) === '[[4,4],"compute",[4,4]]',
    'instance count resets in encoder order before compute and again on clear')
  let destroys = 0
  args.destroy = () => { destroys++ }
  shards.destroy()
  shards.destroy()
  shards.step(shardEncoder, { camera, dt: 1 / 60, viewport: [160, 120] })
  shards.clear(shardEncoder)
  const emitted = shards.emitShardRaw(0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1)
  check(destroys === 1 && commands.length === 3 && !shards.active && !emitted, 'destroyed debris stays inert')


  globalThis.GPUMapMode ??= { READ: 1 }
  const { BrickPages } = await import('../page/paged-bricks.ts')
  const { GpuBrickPredictor } = await import('../page/paged-predict.ts')
  const { GpuCascadeMips } = await import('../page/paged-cascade-mips.ts')
  const { READY } = await import('../page/world-slots.ts')
  const levels = [0, 1].map(() => ({ grid: [4, 4, 4], holds: () => true, slot: () => 0,
    state: [READY], provisional: [0], top: [128], key: [0, 0, 0] }))
  const predictor = new GpuBrickPredictor(device)
  predictor.onOverflow = () => assert.fail('unexpected overflow')
  const cascadeMips = new GpuCascadeMips(device, 0, 1024)
  const ring = [{ seq: 1, centre: [16, 16, 16], radius: 3, seed: 1, lo: [12, 12, 12], hi: [20, 20, 20] }]
  const pages = Object.assign(Object.create(BrickPages.prototype), {
    predictor, cascadeMips, scratchBase: 1024, scratchWords: 8192,
    prediction: { hasActivePrediction: () => true, dirty: true, ring, confirmedRev: 0, stats: { gpuDispatches: 0 } },
  })
  const world = { flush() { pages.syncPrediction(device, levels, [0, 32], opts.poolBuffer, {}, []) } }
  passes.length = 0
  pages.flushFrame(world, encoder)
  cascadeMips.markSector(1, 0, 0, 0, 128)
  pages.syncCascadeMips(levels, opts.poolBuffer, true, 4, encoder)
  check(standalone === 0 && submissions === 0 && passes.includes('paged-predict-commit') &&
    passes.includes('paged-cascade-mips-write-L1'), 'prediction and mip passes share the frame with zero standalone submissions')
  assert.equal(maps, 0)
  device.queue.submit([encoder.finish()])
  await Promise.resolve()
  assert.equal(maps, 1)
  await Promise.resolve()
  assert.throws(() => pages.flushFrame({ flush() { throw Error('interrupted') } }, encoder), /interrupted/)
  pages.prediction.gpuApplied = false
  pages.prediction.dirty = true
  world.flush()
  check(standalone === 1 && submissions === 2, 'overflow maps after frame submit and interrupted flush restores standalone mode')
  predictor.destroy()
  cascadeMips.destroy()
}

{
  const { SHARD_COMPUTE_WGSL, SHARD_COMPUTE_SUBGROUPS_WGSL } = await import('../page/debris-shards.ts')
  for (const code of [SHARD_COMPUTE_WGSL, SHARD_COMPUTE_SUBGROUPS_WGSL]) {
    assert.match(code, /pagedKind\(brickAddr, cell\)/)
    assert.doesNotMatch(code, /leafNode\(|leafKind\(|paged: bool/)
  }
  check(true, 'both debris kernels use only paged collision lookups')
}

{
  const { packShardSurfaceAttr, SHARD_RENDER_WGSL } = await import('../page/debris-shards.ts')
  const attr = packShardSurfaceAttr(1, 1, 1, 12, 0.25, 1, 0)
  check(((attr >>> 20) & 15) === 8 && SHARD_RENDER_WGSL.includes('max(0.045, r * r)'),
    'shards encode sqrt roughness and square the inherited code for lighting')
  const pool = new Uint32Array(65536)
  const start = initSyntheticPagedPoolHeader(pool)
  for (const mat of [5, 7, 11, 12, 13, 15]) {
    const { poolRoot } = encodeSyntheticPagedSbv(pool, start, [4, 4, 4], () => mat | 256)
    const meta = pool[pool[pool[poolRoot + 260]] + 3]
    check(Boolean(meta & 0x10000000) === [5, 11, 13, 15].includes(mat), 'synthetic brick transparency for material ' + mat)
  }
}

assert.equal(failed, 0, `${failed} check(s) failed`)
console.log(`dynamic-sbv-abi: ${passed}/${passed} checks passed`)
