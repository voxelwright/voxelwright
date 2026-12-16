// Headless Wasm ABI verification for Phase 4B (#1777):
// - Shared 64-byte DynamicSbvDesc binary readback from core.wasm
// - RegionHandle O(1) instant & queued detach + stale/double-detach guards
// - Bounded active Dynamic SBV budgets (desktop 64 / phone 24)
// - Batched rubble re-stamping into paged::Store (world_rev + BMD2 + paged_confirm collision)
// - Brick-level structural connectivity + stress check over Wasm FFI
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const coreWasm = await readFile(new URL('../page/core.wasm', import.meta.url))
const instantiate = async () => (await WebAssembly.instantiate(coreWasm, {})).instance.exports

const ASPHALT_KIND = (6 << 0) | (1 << 8) // material ASPHALT = 6 (kinds.rs)
const CONCRETE_KIND = (7 << 0) | (1 << 8) // material CONCRETE = 7
const BRICK_KIND = (8 << 0) | (1 << 8) // material BRICK = 8

function writeEditBox(core, x0, x1, y0, y1, z0, z1, kind) {
  const words = [5, 1, x0, x1, y0, y1, z0, z1, kind]
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

function readSbvDescs(core) {
  const count = core.bodies_sbv_sync()
  const ptr = core.bodies_sbv_ptr()
  assert.equal(core.bodies_sbv_count(), count)
  assert.equal(ptr % 16, 0, 'DynamicSbvDesc buffer must be 16-byte aligned in Wasm linear memory')
  const out = []
  const view = new DataView(core.memory.buffer, ptr, count * 64)
  for (let i = 0; i < count; i++) {
    const o = i * 64
    const extentsPacked = view.getUint32(o + 60, true)
    out.push({
      bodyId: view.getUint32(o + 0, true),
      regionHandle: view.getUint32(o + 4, true),
      poolRoot: view.getUint32(o + 8, true),
      flagsLod: view.getUint32(o + 12, true),
      pos: [view.getFloat32(o + 16, true), view.getFloat32(o + 20, true), view.getFloat32(o + 24, true)],
      voxelScale: view.getFloat32(o + 28, true),
      quat: [
        view.getFloat32(o + 32, true),
        view.getFloat32(o + 36, true),
        view.getFloat32(o + 40, true),
        view.getFloat32(o + 44, true),
      ],
      localOrigin: [view.getInt32(o + 48, true), view.getInt32(o + 52, true), view.getInt32(o + 56, true)],
      extents: [extentsPacked & 0x3ff, (extentsPacked >> 10) & 0x3ff, (extentsPacked >> 20) & 0x3ff],
    })
  }
  return out
}

test('DynamicSbvDesc 64-byte ABI readback and RegionHandle O(1) instant + queued detach', async () => {
  const core = await instantiate()
  writeEditBox(core, 640, 800, 2398, 2401, 4000, 4120, ASPHALT_KIND)

  const h1 = core.bodies_region_register(0x1234, 680, 2420, 4040, 8, 4, 8, CONCRETE_KIND)
  const h2 = core.bodies_region_register(0x5678, 700, 2420, 4040, 4, 4, 4, BRICK_KIND)
  assert.ok(h1 > 0 && h2 > 0, 'region handles must be non-zero')
  assert.equal(core.bodies_region_register(1, 0, 0, 0, 0, 4, 4, BRICK_KIND), 0, 'zero extent rejected')

  // Instant O(1) detach + double-detach guard.
  const id1 = core.bodies_region_detach(h1, 0, -2, 0, 0, 0, 0)
  assert.ok(id1 > 0, 'instant detach must return spawned body id')
  assert.equal(core.bodies_region_detach(h1, 0, 0, 0, 0, 0, 0), 0, 'double detach rejected')
  assert.equal(core.bodies_region_detach(0, 0, 0, 0, 0, 0, 0), 0, 'handle 0 rejected')

  // Queued O(1) detach executes on the next bodies_advance tick.
  assert.equal(core.bodies_region_queue_detach(h2, 1, 0, 0, 0, 0, 0), 1)
  assert.equal(core.bodies_region_queue_detach(h2, 0, 0, 0, 0, 0, 0), 0, 'duplicate queue rejected')
  core.bodies_advance(1 / 120)

  const descs = readSbvDescs(core)
  assert.equal(descs.length, 2)
  const d1 = descs.find((d) => d.bodyId === id1)
  assert.ok(d1)
  assert.equal(d1.regionHandle, h1)
  assert.equal(d1.poolRoot, 0x1234)
  assert.equal(d1.flagsLod & 0x0f, 0, 'L0 LOD bits')
  assert.notEqual(d1.flagsLod & (1 << 4), 0, 'SBV_FLAG_ACTIVE set')
  assert.notEqual(d1.flagsLod & (1 << 5), 0, 'SBV_FLAG_CAST_SHADOW set')
  assert.notEqual(d1.flagsLod & (1 << 10), 0, 'SBV_FLAG_REGION_DETACHED set')
  assert.ok(Math.abs(d1.voxelScale - 0.1) < 1e-6, `expected 0.1 m cell scale, got ${d1.voxelScale}`)
  // Phase 4C (#1778): localOrigin is COM-relative signed voxels `[-round(com)]` matching Phase 4A's WGSL contract.
  assert.deepEqual(d1.localOrigin, [-4, -2, -4])
  assert.deepEqual(d1.extents, [8, 4, 8])
  assert.ok(Math.abs(d1.pos[0] - 68.4) < 0.25, `world pos_x in metres mismatch: ${d1.pos[0]}`)
  const qLen = Math.hypot(...d1.quat)
  assert.ok(Math.abs(qLen - 1.0) < 1e-4, `quaternion must be unit length, got ${qLen}`)
})

test('Bounded active Dynamic SBV budget on desktop and phone tiers', async () => {
  for (const [tier, expectedCap, spawnCount] of [[2, 24, 34], [0, 64, 72]]) {
    const core = await instantiate()
    core.world_budget(tier, 16, 0, 0)
    writeEditBox(core, 640, 820, 2398, 2401, 4000, 4120, ASPHALT_KIND)
    for (let i = 0; i < spawnCount; i++) {
      const h = core.bodies_region_register(100 + i, 660 + (i % 10) * 6, 2420, 4010 + Math.floor(i / 10) * 6, 4, 4, 4, BRICK_KIND)
      assert.ok(h > 0)
      assert.ok(core.bodies_region_detach(h, 0, 0, 0, 0, 0, 0) > 0)
    }
    const descs = readSbvDescs(core)
    assert.ok(descs.length <= expectedCap, `tier ${tier}: active SBVs ${descs.length} exceeded cap ${expectedCap}`)
  }
})

test('Batched rubble re-stamping into paged::Store advances world_rev and updates static collision', async () => {
  const core = await instantiate()
  assert.equal(core.paged_open(1 << 20), 1)
  writeEditBox(core, 640, 760, 2398, 2401, 4000, 4100, ASPHALT_KIND)

  const h = core.bodies_region_register(0x9001, 690, 2406, 4040, 6, 3, 6, BRICK_KIND)
  assert.ok(h > 0)
  assert.ok(core.bodies_region_detach(h, 0, -4, 0, 1.8, 0.2, 1.4) > 0)

  // Step until the masonry Dynamic SBV settles back into static rubble.
  for (let i = 0; i < 360; i++) {
    core.bodies_advance(1 / 60)
    if (core.bodies_sbv_sync() === 0) break
  }
  assert.equal(core.bodies_sbv_sync(), 0, 'settled Dynamic SBV must free its active slot')

  const stampWords = core.bodies_rubble_stamp_drain()
  assert.ok(stampWords > 2, `expected drained rubble stamp words, got ${stampWords}`)
  const revBefore = core.paged_stat(4)
  const published = core.paged_stamp_rubble(1)
  assert.ok(published >= 0, `paged_stamp_rubble failed with ${published}`)
  const revAfter = core.paged_stat(4)
  assert.ok(revAfter > revBefore, `world_rev must advance (${revBefore} -> ${revAfter})`)
  assert.equal(core.paged_stat(5), 1, 'acked_intent_id must advance to 1')

  // Confirm the stamped rubble BMD2 delta into static collision on a fresh Bodies instance.
  const pktLen = core.paged_stat(20)
  const dmgLen = core.paged_stat(22)
  assert.ok(pktLen > 5 && dmgLen > 0, `expected BMD2 packet (${pktLen}) and damage masks (${dmgLen})`)
  const pktPtr = core.paged_packet()
  const dmgPtr = core.paged_damage()
  const packet = new Uint32Array(core.memory.buffer, pktPtr, pktLen).slice()
  const damage = new Uint32Array(core.memory.buffer, dmgPtr, dmgLen).slice()

  const peer = await instantiate()
  const room = peer.paged_room(packet.length + damage.length)
  const dst = new Uint32Array(peer.memory.buffer, room, packet.length + damage.length)
  dst.set(packet, 0)
  dst.set(damage, packet.length)
  assert.equal(peer.paged_confirm(damage.length), 1, 'peer paged_confirm must accept rubble BMD2 delta')

  let solidAboveFloor = 0
  for (let x = 682; x <= 704; x++) {
    for (let z = 4032; z <= 4054; z++) {
      if (peer.world_solid(x, 2401, z)) solidAboveFloor++
    }
  }
  assert.ok(solidAboveFloor > 10, `confirmed peer must see settled rubble in static collision, got ${solidAboveFloor} cells`)
})

test('Brick-level structural check over Wasm FFI releases disconnected islands and guards bad/overflowing bounds', async () => {
  const core = await instantiate()
  assert.equal(core.bodies_structural_brick_check(0, 0, 0, 0, 4, 4), -1, 'zero dim rejected')
  assert.equal(core.bodies_structural_brick_check(0, 0, 0, 33, 4, 4), -1, 'oversized dim rejected')
  assert.equal(core.bodies_structural_brick_check(2147483644, 0, 0, 2, 1, 1), -1, 'overflowing i32 bounds rejected')
  assert.equal(core.bodies_region_register(1, 2147483644, 0, 0, 8, 4, 4, BRICK_KIND), 0, 'overflowing region bounds rejected')

  writeEditBox(core, 640, 656, 2400, 2401, 4000, 4016, ASPHALT_KIND)
  // Intact pillar anchored on floor y=2400 -> 0 detached clusters.
  writeEditBox(core, 644, 648, 2401, 2409, 4004, 4008, BRICK_KIND)
  assert.equal(core.bodies_structural_brick_check(640, 2400, 4000, 4, 4, 4), 0)

  // Floating brick island above air gap -> released into 1 Dynamic SBV and cleared from static ground.
  writeEditBox(core, 648, 652, 2410, 2414, 4004, 4008, BRICK_KIND)
  assert.equal(core.world_solid(649, 2411, 4005), 1)
  assert.equal(core.bodies_structural_brick_check(640, 2400, 4000, 4, 4, 4), 1)
  assert.equal(core.world_solid(649, 2411, 4005), 0, 'released cluster must clear static collision')
  assert.equal(core.bodies_sbv_sync(), 1, 'released cluster must become an active Dynamic SBV')
  assert.equal(core.bodies_structural_brick_check(640, 2400, 4000, 4, 4, 4), 0, 'second check sees nothing left')
})

test('Rubble stamp retry, post-drain edit reconciliation, and world_forget isolation over Wasm FFI', async () => {
  const core = await instantiate()
  assert.equal(core.paged_open(1 << 20), 1)
  writeEditBox(core, 640, 760, 2398, 2401, 4000, 4100, ASPHALT_KIND)

  // Verify RegionHandle detach clears static collision ownership immediately.
  writeEditBox(core, 690, 694, 2404, 2408, 4040, 4044, BRICK_KIND)
  assert.equal(core.world_solid(691, 2405, 4041), 1)
  const h = core.bodies_region_register(0x9002, 690, 2404, 4040, 4, 4, 4, BRICK_KIND)
  assert.ok(h > 0)
  assert.ok(core.bodies_region_detach(h, 0, -2, 0, 0, 0, 0) > 0)
  assert.equal(core.world_solid(691, 2405, 4041), 0, 'detach must clear static collision')

  for (let i = 0; i < 360; i++) {
    core.bodies_advance(1 / 60)
    if (core.bodies_sbv_sync() === 0) break
  }
  const n1 = core.bodies_rubble_stamp_drain()
  assert.ok(n1 > 2)
  const ptr1 = core.bodies_rubble_stamp_ptr()
  const staged = new Int32Array(core.memory.buffer, ptr1, n1).slice()
  const rx = staged[2]
  const ry = staged[4]
  const rz = staged[5]

  // Clear one drained rubble cell via world_edit BEFORE stamping -> must NOT resurrect!
  writeEditBox(core, rx, rx + 1, ry, ry + 1, rz, rz + 1, 0)

  // Failed out-of-sequence stamp must preserve staged batch across repeated drains and retry.
  assert.ok(core.paged_stamp_rubble(99) < 0, 'out-of-sequence stamp must fail')
  assert.ok(core.bodies_rubble_stamp_drain() > 2, 'staged batch must survive failed stamp and repeated drain')
  assert.ok(core.paged_stamp_rubble(1) >= 0, 'retry with valid intent must succeed')
  assert.equal(core.paged_kind(rx, ry, rz), 0, 'cleared cell must stay air in paged store')

  // Settled rubble from one world must never leak past world_forget into a fresh paged store.
  const h2 = core.bodies_region_register(0x9003, 696, 2404, 4040, 4, 4, 4, BRICK_KIND)
  assert.ok(core.bodies_region_detach(h2, 0, -2, 0, 0, 0, 0) > 0)
  for (let i = 0; i < 360; i++) {
    core.bodies_advance(1 / 60)
    if (core.bodies_sbv_sync() === 0) break
  }
  assert.ok(core.bodies_rubble_stamp_drain() > 2)
  core.world_forget()
  assert.equal(core.paged_open(1 << 20), 1)
  const pubAfterReset = core.paged_stamp_rubble(1)
  assert.equal(pubAfterReset, 0, 'world_forget must discard previous world staged rubble')
  assert.equal(core.paged_stat(20), 0, 'no delta packet from previous world after world_forget')

  // world_podium switch must also discard stale edits_room words so fallback cannot leak them.
  const stale = [1, 1, 690, 692, 2401, 4040, BRICK_KIND]
  const ep = core.edits_room(stale.length)
  new Int32Array(core.memory.buffer, ep, stale.length).set(stale)
  core.world_podium(1)
  assert.equal(core.paged_open(1 << 20), 1)
  assert.equal(core.paged_stamp_rubble(1), 0, 'world_podium must clear edit scratch fallback')
  assert.equal(core.paged_stat(20), 0)
  core.world_podium(0)

  // Immediate detach preserves out_pending so the next bodies_advance delivers EDIT_BOXES (tag 15).
  writeEditBox(core, 640, 760, 2398, 2401, 4000, 4100, ASPHALT_KIND)
  writeEditBox(core, 710, 714, 2404, 2408, 4040, 4044, BRICK_KIND)
  const h3 = core.bodies_region_register(0x9004, 710, 2404, 4040, 4, 4, 4, BRICK_KIND)
  assert.ok(core.bodies_region_detach(h3, 0, 0, 0, 0, 0, 0) > 0)
  const wLen = core.bodies_advance(1 / 120)
  const wPtr = core.bodies_words()
  const words = new Uint32Array(core.memory.buffer, wPtr, wLen)
  let sawEditBoxes = false
  for (let off = 0; off + 1 < words.length; ) {
    const tag = words[off]
    const len = words[off + 1]
    if (tag === 15) sawEditBoxes = true
    off += 2 + len
  }
  assert.ok(sawEditBoxes, 'immediate bodies_region_detach must preserve EDIT_BOXES for the next bodies_advance')
})

test('a cropped wall stays attached only through actual exterior face contacts', async () => {
  const core = await instantiate()
  const check = () => core.bodies_structural_brick_check(640, 2400, 4000, 6, 10, 6)
  writeEditBox(core, 636, 668, 2412, 2416, 4004, 4008, BRICK_KIND)
  writeEditBox(core, 652, 656, 2436, 2444, 4012, 4016, CONCRETE_KIND)
  assert.equal(check(), 0)
  // Two disconnected islands in one seam brick, only the first has an outside neighbour.
  writeEditBox(core, 639, 641, 2420, 2421, 4008, 4009, BRICK_KIND)
  writeEditBox(core, 640, 641, 2423, 2424, 4011, 4012, BRICK_KIND)
  assert.equal(check(), 1)
  assert.equal(core.world_solid(640, 2420, 4008), 1)
  assert.equal(core.world_solid(640, 2423, 4011), 0)
  writeEditBox(core, 639, 640, 2420, 2421, 4008, 4009, 0)
  assert.equal(check(), 1)
  assert.equal(core.world_solid(640, 2420, 4008), 0)
})

test('the first queued detach keeps the real idle solver busy through the next step', async () => {
  const c = await instantiate()
  const handle = c.bodies_region_register(1, 680, 2420, 4040, 4, 4, 4, BRICK_KIND)
  assert.equal(c.bodies_count(), 0)
  assert.equal(c.bodies_region_queue_detach(handle, 0, 0, 0, 0, 0, 0), 1)
  assert.ok(c.bodies_count() > 0)
  c.bodies_advance(1 / 60)
  assert.equal(c.bodies_sbv_sync(), 1)
})
